/**
 * Pocket Quiz V2.0 — 本地硬盘持久化服务与前端集成测试
 * 覆盖：Node 服务安全边界、读写生命周期、乐观并发、损坏/未来版本保护、
 * Python 3 内嵌回退一致性、StorageAdapter local-file 集成（事务/断线/冲突/播种/损坏）。
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import * as net from 'node:net';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createStorageAdapter, StorageWriteError } from '../src/storage/storage-adapter';
import type { StorageLike } from '../src/storage/storage-adapter';
import {
  LOCAL_BOOTSTRAP_NOTICE, LOCAL_FILE_MESSAGES, LocalServerError, LocalServerStorageBackend,
  detectLocalServerSession, hasBrowserProgress, takeUrlLocalToken,
} from '../src/storage/local-server-backend';
import type { FetchLike } from '../src/storage/local-server-backend';
import { DEFAULT_USER_PREFS, STORAGE_KEYS, createQuestionRecord } from '../src/types';
import type { AttemptLogEntry, Bank } from '../src/types';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_MJS = path.join(ROOT, 'scripts', 'local-server.mjs');
const SERVER_PY = path.join(ROOT, 'scripts', 'local-server.py');
const COMMAND = path.join(ROOT, '开始刷题.command');
const BATCH = path.join(ROOT, '开始刷题.bat');

interface Ready { url: string; port: number; token: string; dataFile: string; }
interface ServerHandle {
  child: ChildProcess;
  ready: Ready;
  baseUrl: string;
  stop: () => Promise<void>;
  stderr: () => string;
}
interface SnapshotJson {
  stats: Record<string, { attempts?: number; note?: string }>;
  prefs: { theme: string; dailyGoal: number };
  attemptLog: unknown[];
  sequentialCursors: Record<string, number>;
  extraBanks: Bank[];
  receipts: string[];
  migration?: unknown;
}
interface ApiJson {
  ok: boolean;
  status: string;
  revision: number;
  updatedAt: string | null;
  data: SnapshotJson;
  error?: unknown;
  code?: string;
  currentRevision?: number;
  expectedRevision?: number;
  dataFile?: string;
  mode?: string;
  [key: string]: unknown;
}
const EMPTY_API_JSON: ApiJson = {
  ok: false, status: '', revision: 0, updatedAt: null,
  data: { stats: {}, prefs: { theme: '', dailyGoal: 0 }, attemptLog: [], sequentialCursors: {}, extraBanks: [], receipts: [] },
};
interface HttpResult { status: number; headers: http.IncomingHttpHeaders; text: string; json: ApiJson; }

type EnvMap = Record<string, string | undefined>;

class FakeLocalStorage implements StorageLike {
  readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.has(key) ? this.map.get(key)! : null; }
  setItem(key: string, value: string) { this.map.set(key, String(value)); }
  removeItem(key: string) { this.map.delete(key); }
}

const children = new Set<ChildProcess>();
const tempDirs: string[] = [];

function makeTempDir(prefix = 'pq-local-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish();
    }, 3000);
    child.once('exit', finish);
    try { child.kill('SIGTERM'); } catch { finish(); }
  });
}

afterEach(async () => {
  await Promise.all([...children].map(child => stopChild(child)));
  children.clear();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function startServerProcess(
  command: string, args: string[], options: { env?: EnvMap; cwd?: string } = {},
): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? ROOT,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`服务启动超时\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 15000);
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.stdout?.on('data', chunk => {
      stdout += String(chunk);
      if (settled) return;
      const match = /(?:^|\n)PQ_SERVER_READY (\{[^\n]*\})/.exec(stdout);
      if (!match) return;
      settled = true;
      clearTimeout(timer);
      try {
        const ready = JSON.parse(match[1]!) as Ready;
        resolve({
          child, ready, baseUrl: `http://127.0.0.1:${ready.port}`,
          stop: () => stopChild(child),
          stderr: () => stderr,
        });
      } catch (error) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(error);
      }
    });
    child.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`服务提前退出 (${code})\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });
}

function startNodeServer(dataDir: string, extraArgs: string[] = []) {
  return startServerProcess(process.execPath, [SERVER_MJS, '--port', '0', '--no-open', '--data-dir', dataDir, ...extraArgs]);
}

function commandPath(name: string) {
  const found = spawnSync('/bin/bash', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  return found.status === 0 ? found.stdout.trim() : null;
}

const PYTHON3 = commandPath('python3');

function startPythonServer(dataDir: string, extraArgs: string[] = []) {
  if (!PYTHON3) throw new Error('python3 not available');
  return startServerProcess(PYTHON3, [SERVER_PY, '--port', '0', '--no-open', '--data-dir', dataDir, ...extraArgs]);
}

type ServerKind = 'node' | 'python';
const SERVER_KINDS: ServerKind[] = ['node', 'python'];

function startKind(kind: ServerKind, dataDir: string, extraArgs: string[] = []) {
  return kind === 'python' ? startPythonServer(dataDir, extraArgs) : startNodeServer(dataDir, extraArgs);
}

/** 使用原始 path 发送请求（不经过 URL 规范化），以便测试真实的路径穿越请求。 */
function httpRequest(
  baseUrl: string, method: string, rawPath: string,
  options: { headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<HttpResult> {
  const base = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.body !== undefined && headers['Content-Length'] === undefined && headers['content-length'] === undefined) {
      headers['Content-Length'] = String(Buffer.byteLength(options.body));
    }
    const req = http.request({
      hostname: base.hostname,
      port: Number(base.port),
      path: rawPath,
      method,
      headers,
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk as Buffer));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: ApiJson = EMPTY_API_JSON;
        try { json = JSON.parse(text) as ApiJson; } catch { /* non-JSON body */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('request timeout')));
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function api(
  server: ServerHandle, method: string, pathname: string, token: string | null,
  body?: unknown, extraHeaders: Record<string, string> = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (token !== null) headers['X-PQ-Token'] = token;
  let payload: string | Buffer | undefined;
  if (body !== undefined) {
    if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/json';
    payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  }
  return httpRequest(server.baseUrl, method, pathname, { headers, body: payload });
}

function sampleData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stats: {},
    prefs: { ...DEFAULT_USER_PREFS },
    attemptLog: [],
    activeSession: null,
    sequentialCursors: {},
    extraBanks: [],
    receipts: [],
    lastSavedAt: 0,
    lastBackupAt: 0,
    ...overrides,
  };
}

function attempt(index = 1, overrides: Partial<AttemptLogEntry & { attemptId?: string }> = {}) {
  return {
    ts: 1_700_000_000_000 + index,
    key: 'bank::q1',
    bankId: 'bank',
    category: 'c',
    tags: [] as string[],
    outcome: 'right' as const,
    attemptId: `a${index}`,
    ...overrides,
  };
}

function bank(id: string): Bank {
  return {
    bankId: id, bankVersion: '1', subject: '数学', title: id, baseTitle: id, description: '', fileName: `${id}.json`,
    source: 'import', issues: [],
    questions: [{ id: 'Q1', bankId: id, bankTitle: id, orderIndex: 0, kind: 'choice', mode: 'single',
      originType: '选择题', category: 'c', tags: [], sourceRef: '', stem: id, options: [{ id: 'A', text: 'a' }, { id: 'B', text: 'b' }],
      correctOptionIds: ['A'], explanation: '' }],
  };
}

function backupPayload() {
  return {
    backupFormat: 'portable-quiz-backup-v2', version: 2, exportedAt: new Date().toISOString(),
    stats: { 'bank::q1': { ...createQuestionRecord({ attempts: 5, rightCount: 4, note: '备份' }), fingerprint: 'v2:abc' } },
    prefs: { ...DEFAULT_USER_PREFS, theme: 'dark', dailyGoal: 25 },
    attemptLog: [attempt(7, { attemptId: 'backup:1' })],
    sequentialCursors: { 'bank::c': 3 },
    extraBanks: [bank('import:restored')],
    bankDependencies: [],
  };
}

function readEmbeddedPython() {
  const text = fs.readFileSync(COMMAND, 'utf8');
  const marker = "<< 'PYEOF'\n";
  const start = text.indexOf(marker);
  if (start < 0) return null;
  const bodyStart = start + marker.length;
  const end = text.indexOf('\nPYEOF\n', bodyStart);
  return text.slice(bodyStart, end) + '\n';
}

describe('local-server.mjs', () => {
  it('starts on 127.0.0.1 with an ephemeral port, 64-hex token and required health headers', async () => {
    const dataDir = makeTempDir();
    const server = await startNodeServer(dataDir);
    expect(server.ready.port).toBeGreaterThan(0);
    expect(server.ready.token).toMatch(/^[0-9a-f]{64}$/);
    expect(server.ready.url).toBe(`http://127.0.0.1:${server.ready.port}/?pq_token=${server.ready.token}`);
    expect(server.ready.dataFile).toBe(path.join(dataDir, 'progress.json'));

    const origin = `http://127.0.0.1:${server.ready.port}`;
    const health = await api(server, 'GET', '/api/health', server.ready.token, undefined, { Origin: origin });
    expect(health.status).toBe(200);
    expect(health.headers['content-type']).toContain('application/json');
    expect(health.headers['cache-control']).toBe('no-store');
    expect(health.headers['x-content-type-options']).toBe('nosniff');
    expect(health.json).toMatchObject({
      ok: true, mode: 'local-file', dataFile: server.ready.dataFile, revision: 0, status: 'missing', updatedAt: null,
    });
  });

  it('blocks auth failures, bad Host/Origin, private static paths, traversal and symlink escapes', async () => {
    const dataDir = makeTempDir();
    const server = await startNodeServer(dataDir);
    const token = server.ready.token;
    const origin = `http://127.0.0.1:${server.ready.port}`;
    fs.mkdirSync(path.dirname(server.ready.dataFile), { recursive: true });
    fs.writeFileSync(server.ready.dataFile, JSON.stringify({
      schemaVersion: 2, revision: 1, updatedAt: '2026-01-01T00:00:00.000Z', data: { secret: 'DO-NOT-LEAK' },
    }));

    const noToken = await api(server, 'GET', '/api/state', null);
    expect([401, 403]).toContain(noToken.status);
    expect(noToken.text).not.toContain('DO-NOT-LEAK');
    const wrongToken = await api(server, 'GET', '/api/state', '0'.repeat(64));
    expect([401, 403]).toContain(wrongToken.status);
    const shortToken = await api(server, 'GET', '/api/state', 'abc');
    expect([401, 403]).toContain(shortToken.status);
    expect((await api(server, 'GET', '/api/state', token, undefined, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await api(server, 'GET', '/api/state', token, undefined, { Origin: 'null' })).status).toBe(403);
    expect((await api(server, 'GET', '/api/state', token, undefined, { Host: 'evil.example' })).status).toBe(403);
    expect((await api(server, 'GET', '/api/state', token, undefined, { Host: `127.0.0.1:${server.ready.port + 1}` })).status).toBe(403);
    const okState = await api(server, 'GET', '/api/state', token, undefined, { Origin: origin });
    expect(okState.status).toBe(200);
    expect(okState.json).toMatchObject({ ok: true, status: 'ok', revision: 1 });
    expect(okState.headers['cache-control']).toBe('no-store');
    expect(okState.headers['x-content-type-options']).toBe('nosniff');

    for (const [staticPath, type] of [
      ['/', 'text/html'], ['/index.html', 'text/html'], ['/assets/style.css', 'text/css'], ['/banks/_manifest.js', 'text/javascript'],
    ] as const) {
      const res = await httpRequest(server.baseUrl, 'GET', staticPath);
      expect(res.status, staticPath).toBe(200);
      expect(res.headers['content-type'], staticPath).toContain(type);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    }

    const blocked = [
      '/data/progress.json', '/data/README.txt', '/src/main.ts', '/scripts/local-server.mjs', '/scripts/local-server.py',
      '/tests/local-server.test.ts', '/package.json', '/.git/HEAD', '/node_modules/vitest/package.json',
      '/../package.json', '/%2e%2e/package.json', '/assets/%2e%2e/%2e%2e/package.json',
      '/assets/..%2f..%2fpackage.json', '/assets/%5c..%5cpackage.json', '/index.html%00.js',
    ];
    for (const staticPath of blocked) {
      const res = await httpRequest(server.baseUrl, 'GET', staticPath);
      expect([403, 404], `${staticPath} -> ${res.status}`).toContain(res.status);
      expect(res.text, staticPath).not.toContain('DO-NOT-LEAK');
    }

    const tricksDir = path.join(ROOT, 'banks', 'local');
    fs.mkdirSync(tricksDir, { recursive: true });
    const linkPath = path.join(tricksDir, `__pq_escape_${process.pid}_${Date.now()}`);
    const secretFile = path.join(makeTempDir('pq-secret-'), 'secret.txt');
    fs.writeFileSync(secretFile, 'TOP-SECRET-SYMLINK');
    fs.symlinkSync(secretFile, linkPath);
    try {
      const res = await httpRequest(server.baseUrl, 'GET', `/banks/local/${path.basename(linkPath)}`);
      expect([403, 404]).toContain(res.status);
      expect(res.text).not.toContain('TOP-SECRET-SYMLINK');
    } finally {
      fs.rmSync(linkPath, { force: true });
    }
  });

  it('supports missing -> PUT -> GET lifecycle with atomic writes, .prev rollback and /api/commit alias', async () => {
    const dataDir = makeTempDir();
    const server = await startNodeServer(dataDir);
    const token = server.ready.token;
    const file = server.ready.dataFile;
    const origin = `http://127.0.0.1:${server.ready.port}`;

    const initial = await api(server, 'GET', '/api/state', token, undefined, { Origin: origin });
    expect(initial.status).toBe(200);
    expect(initial.json).toEqual({ ok: true, status: 'missing', revision: 0, data: null });
    expect(fs.existsSync(file)).toBe(false);

    const snap1 = sampleData({ stats: { 'bank::q1': { attempts: 1 } }, sequentialCursors: { c1: 1 } });
    const first = await api(server, 'PUT', '/api/state', token, { expectedRevision: 0, data: snap1 });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ ok: true, revision: 1 });
    expect(typeof first.json.updatedAt).toBe('string');
    const disk1 = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(disk1).toMatchObject({ schemaVersion: 2, revision: 1, updatedAt: first.json.updatedAt });
    expect(disk1.data).toEqual(snap1);
    expect(fs.readdirSync(dataDir).filter(name => name.endsWith('.tmp'))).toEqual([]);

    const after1 = await api(server, 'GET', '/api/state', token);
    expect(after1.status).toBe(200);
    expect(after1.json).toMatchObject({ ok: true, status: 'ok', revision: 1, updatedAt: first.json.updatedAt });
    expect(after1.json.data).toEqual(snap1);
    const health1 = await api(server, 'GET', '/api/health', token);
    expect(health1.json).toMatchObject({
      ok: true, mode: 'local-file', dataFile: file, revision: 1, status: 'ok', updatedAt: first.json.updatedAt,
    });

    const snap2 = sampleData({ stats: { 'bank::q1': { attempts: 2 } }, sequentialCursors: { c1: 2 } });
    const second = await api(server, 'PUT', '/api/state', token, { expectedRevision: 1, data: snap2 });
    expect(second.status).toBe(200);
    expect(second.json).toMatchObject({ ok: true, revision: 2 });
    const prev = JSON.parse(fs.readFileSync(`${file}.prev`, 'utf8'));
    expect(prev).toMatchObject({ schemaVersion: 2, revision: 1 });
    expect(prev.data).toEqual(snap1);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).data).toEqual(snap2);
    expect(fs.readdirSync(dataDir).filter(name => name.endsWith('.tmp'))).toEqual([]);

    const snap3 = sampleData({ stats: { 'bank::q1': { attempts: 3 } } });
    const third = await api(server, 'POST', '/api/commit', token, { expectedRevision: 2, data: snap3 });
    expect(third.status).toBe(200);
    expect(third.json).toMatchObject({ ok: true, revision: 3 });
    expect(JSON.parse(fs.readFileSync(`${file}.prev`, 'utf8')).revision).toBe(2);
    const commitGet = await api(server, 'GET', '/api/commit', token);
    expect(commitGet.status).toBe(200);
    expect(commitGet.json).toMatchObject({ ok: true, status: 'ok', revision: 3 });
    expect(commitGet.json.data).toEqual(snap3);
  });

  it('enforces optimistic concurrency (409) and serializes concurrent writes', async () => {
    const dataDir = makeTempDir();
    const server = await startNodeServer(dataDir);
    const token = server.ready.token;
    const file = server.ready.dataFile;
    const snapA = sampleData({ stats: { marker: 'A' } });
    const snapB = sampleData({ stats: { marker: 'B' } });

    const missingConflict = await api(server, 'PUT', '/api/state', token, { expectedRevision: 1, data: snapA });
    expect(missingConflict.status).toBe(409);
    expect(missingConflict.json).toMatchObject({ ok: false, code: 'revision_conflict', currentRevision: 0, expectedRevision: 1 });
    expect(fs.existsSync(file)).toBe(false);

    expect((await api(server, 'PUT', '/api/state', token, { expectedRevision: 0, data: snapA })).json.revision).toBe(1);
    expect((await api(server, 'PUT', '/api/state', token, { expectedRevision: 1, data: snapA })).json.revision).toBe(2);
    const before = fs.readFileSync(file, 'utf8');
    const stale = await api(server, 'PUT', '/api/state', token, { expectedRevision: 1, data: snapB });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ ok: false, code: 'revision_conflict', currentRevision: 2, expectedRevision: 1 });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect((await api(server, 'GET', '/api/state', token)).json.revision).toBe(2);

    const [first, second] = await Promise.all([
      api(server, 'PUT', '/api/state', token, { expectedRevision: 2, data: snapA }),
      api(server, 'PUT', '/api/state', token, { expectedRevision: 2, data: snapB }),
    ]);
    expect([first.status, second.status].sort((a, b) => a - b)).toEqual([200, 409]);
    expect((await api(server, 'GET', '/api/state', token)).json.revision).toBe(3);
    expect(fs.readdirSync(dataDir).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  it('refuses corrupt/future files, force-backs up first, and rejects malformed requests', async () => {
    const dataDir = makeTempDir();
    const server = await startNodeServer(dataDir);
    const token = server.ready.token;
    const file = server.ready.dataFile;
    const snap = sampleData({ stats: { marker: 'forced' } });

    fs.writeFileSync(file, '{broken json');
    let state = await api(server, 'GET', '/api/state', token);
    expect(state.status).toBe(422);
    expect(state.json).toMatchObject({ ok: false, status: 'corrupt', dataFile: file });
    expect(state.json.error).toBeTruthy();
    let health = await api(server, 'GET', '/api/health', token);
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({ ok: true, mode: 'local-file', dataFile: file, status: 'corrupt', revision: 0, updatedAt: null });
    expect(health.json.error).toBeTruthy();
    const refused = await api(server, 'PUT', '/api/state', token, { expectedRevision: 0, data: snap });
    expect(refused.status).toBe(422);
    expect(refused.json).toMatchObject({ ok: false, status: 'corrupt' });
    expect(fs.readFileSync(file, 'utf8')).toBe('{broken json');
    expect(fs.readdirSync(dataDir).filter(name => name.includes('.corrupt.'))).toEqual([]);
    const forced = await api(server, 'PUT', '/api/state', token, { expectedRevision: 0, data: snap, force: true });
    expect(forced.status).toBe(200);
    expect(forced.json).toMatchObject({ ok: true, revision: 1 });
    const corruptBackups = fs.readdirSync(dataDir).filter(name => name.startsWith('progress.json.corrupt.'));
    expect(corruptBackups.length).toBeGreaterThanOrEqual(1);
    expect(fs.readFileSync(path.join(dataDir, corruptBackups[0]!), 'utf8')).toBe('{broken json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).data).toEqual(snap);

    const futureText = JSON.stringify({
      schemaVersion: 99, revision: 7, updatedAt: '2026-01-01T00:00:00.000Z', data: { future: true },
    });
    fs.writeFileSync(file, futureText);
    state = await api(server, 'GET', '/api/state', token);
    expect(state.status).toBe(422);
    expect(state.json).toMatchObject({ ok: false, status: 'unsupported_version', dataFile: file });
    health = await api(server, 'GET', '/api/health', token);
    expect(health.json).toMatchObject({ ok: true, mode: 'local-file', status: 'corrupt', revision: 7 });
    const futureRefused = await api(server, 'PUT', '/api/state', token, { expectedRevision: 7, data: snap });
    expect(futureRefused.status).toBe(422);
    expect(futureRefused.json).toMatchObject({ ok: false, status: 'unsupported_version' });
    expect(fs.readFileSync(file, 'utf8')).toBe(futureText);
    const futureForced = await api(server, 'PUT', '/api/state', token, { expectedRevision: 7, data: snap, force: true });
    expect(futureForced.status).toBe(200);
    expect(futureForced.json).toMatchObject({ ok: true, revision: 8 });
    const futureBackups = fs.readdirSync(dataDir).filter(name =>
      name.startsWith('progress.json.future.') || name.startsWith('progress.json.corrupt.'));
    expect(futureBackups.some(name => fs.readFileSync(path.join(dataDir, name), 'utf8') === futureText)).toBe(true);

    for (const bad of [
      JSON.stringify({ schemaVersion: 2, revision: -1, updatedAt: 'x', data: {} }),
      JSON.stringify({ schemaVersion: 1, revision: 1, updatedAt: 'x', data: {} }),
      JSON.stringify({ schemaVersion: 2, revision: 1, updatedAt: 'x', data: [] }),
      JSON.stringify({ schemaVersion: 2, revision: 1, updatedAt: {}, data: {} }),
      JSON.stringify([]),
      'null',
    ]) {
      fs.writeFileSync(file, bad);
      const res = await api(server, 'GET', '/api/state', token);
      expect(res.status, bad).toBe(422);
      expect(res.json.status, bad).toBe('corrupt');
      expect(fs.readFileSync(file, 'utf8')).toBe(bad);
    }

    fs.rmSync(file, { force: true });
    const wrongType = await api(server, 'PUT', '/api/state', token,
      JSON.stringify({ expectedRevision: 0, data: snap }), { 'Content-Type': 'text/plain' });
    expect(wrongType.status).toBe(415);
    expect(fs.existsSync(file)).toBe(false);
    const badJson = await api(server, 'PUT', '/api/state', token, '{not json');
    expect(badJson.status).toBe(400);
    for (const badBody of [
      {}, { expectedRevision: 0 }, { expectedRevision: 0, data: [] }, { expectedRevision: -1, data: snap },
      { expectedRevision: 1.5, data: snap }, { expectedRevision: 0, data: snap, force: 'yes' }, { expectedRevision: 0, data: null },
    ]) {
      const res = await api(server, 'PUT', '/api/state', token, badBody);
      expect(res.status, JSON.stringify(badBody)).toBe(400);
    }
    expect(fs.existsSync(file)).toBe(false);
  });

  it('rejects payloads over 25 MB by Content-Length with 413 and stays alive', async () => {
    const dataDir = makeTempDir();
    const server = await startNodeServer(dataDir);
    const token = server.ready.token;
    const limit = 25 * 1024 * 1024;
    const res = await new Promise<HttpResult>((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: server.ready.port,
        path: '/api/state',
        method: 'PUT',
        headers: {
          Host: `127.0.0.1:${server.ready.port}`,
          Origin: `http://127.0.0.1:${server.ready.port}`,
          'X-PQ-Token': token,
          'Content-Type': 'application/json',
          'Content-Length': String(limit + 1),
        },
      }, response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk as Buffer));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: ApiJson = EMPTY_API_JSON;
          try { json = JSON.parse(text) as ApiJson; } catch { /* ignore */ }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json });
        });
      });
      req.on('error', reject);
      req.end();
    });
    expect(res.status).toBe(413);
    expect(res.json).toMatchObject({ ok: false, error: 'payload_too_large' });
    expect(fs.existsSync(server.ready.dataFile)).toBe(false);
    const health = await api(server, 'GET', '/api/health', token);
    expect(health.status).toBe(200);
  });

  it('falls back to a free ephemeral port when the requested port is busy', async () => {
    const first = await startNodeServer(makeTempDir());
    const second = await startServerProcess(process.execPath, [
      SERVER_MJS, '--port', String(first.ready.port), '--no-open', '--data-dir', makeTempDir(),
    ]);
    expect(second.ready.port).toBeGreaterThan(0);
    expect(second.ready.port).not.toBe(first.ready.port);
    const health = await api(second, 'GET', '/api/health', second.ready.token);
    expect(health.status).toBe(200);
  });
});

describe('Python 3 fallback in 开始刷题.command', () => {
  it('keeps launcher files consistent (single canonical Python file, executable command, CRLF batch)', () => {
    expect(readEmbeddedPython()).toBeNull();
    const commandText = fs.readFileSync(COMMAND, 'utf8');
    expect(commandText).not.toContain('\r\n');
    expect(commandText).toContain('scripts/local-server.mjs');
    expect(commandText).toContain('scripts/local-server.py');
    expect(fs.statSync(COMMAND).mode & 0o111).not.toBe(0);

    const batText = fs.readFileSync(BATCH, 'utf8');
    expect(batText.replace(/\r\n/g, '')).not.toContain('\n');
    expect(batText).toContain('\r\n');
    expect(batText).toContain('local-server.mjs');
    expect(batText).toContain('local-server.py');
    expect(batText).toContain('py -3');
    expect(batText).toContain('index.html');
  });

  it('runs without Node on PATH and matches the local-server contract', async () => {
    const python3 = commandPath('python3');
    if (!python3) return;
    const dirnamePath = commandPath('dirname') ?? '/usr/bin/dirname';
    const binDir = makeTempDir('pq-pybin-');
    fs.symlinkSync(python3, path.join(binDir, 'python3'));
    fs.symlinkSync(dirnamePath, path.join(binDir, 'dirname'));
    const env: EnvMap = { ...process.env, PATH: binDir, PQ_NO_OPEN: '1' };
    const noNode = spawnSync('/bin/bash', ['-c', 'command -v node'], { env });
    expect(noNode.status, 'test PATH must not contain node').not.toBe(0);

    const dataDir = makeTempDir();
    const server = await startServerProcess(COMMAND, ['--port', '0', '--no-open', '--data-dir', dataDir], { env, cwd: ROOT });
    const token = server.ready.token;
    const origin = `http://127.0.0.1:${server.ready.port}`;
    const file = server.ready.dataFile;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(file).toBe(path.join(dataDir, 'progress.json'));
    expect(server.ready.url).toBe(`http://127.0.0.1:${server.ready.port}/?pq_token=${token}`);

    const health = await api(server, 'GET', '/api/health', token, undefined, { Origin: origin });
    expect(health.status).toBe(200);
    expect(health.headers['cache-control']).toBe('no-store');
    expect(health.headers['x-content-type-options']).toBe('nosniff');
    expect(health.json).toMatchObject({ ok: true, mode: 'local-file', dataFile: file, revision: 0, status: 'missing', updatedAt: null });

    expect((await httpRequest(server.baseUrl, 'GET', '/index.html')).status).toBe(200);
    for (const blockedPath of ['/data/progress.json', '/data/README.txt', '/src/main.ts', '/package.json', '/%2e%2e/package.json', '/.git/HEAD']) {
      const res = await httpRequest(server.baseUrl, 'GET', blockedPath);
      expect([403, 404], blockedPath).toContain(res.status);
    }
    expect([401, 403]).toContain((await api(server, 'GET', '/api/state', null)).status);
    expect([401, 403]).toContain((await api(server, 'GET', '/api/state', 'f'.repeat(64))).status);
    expect((await api(server, 'GET', '/api/state', token, undefined, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await api(server, 'GET', '/api/state', token, undefined, { Host: 'evil.example' })).status).toBe(403);

    const missing = await api(server, 'GET', '/api/state', token);
    expect(missing.json).toEqual({ ok: true, status: 'missing', revision: 0, data: null });
    const snap1 = sampleData({ stats: { 'bank::q1': { attempts: 1 } } });
    const first = await api(server, 'PUT', '/api/state', token, { expectedRevision: 0, data: snap1 });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ ok: true, revision: 1 });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ schemaVersion: 2, revision: 1 });
    const snap2 = sampleData({ stats: { 'bank::q1': { attempts: 2 } } });
    const second = await api(server, 'PUT', '/api/state', token, { expectedRevision: 1, data: snap2 });
    expect(second.status).toBe(200);
    expect(second.json).toMatchObject({ ok: true, revision: 2 });
    expect(JSON.parse(fs.readFileSync(`${file}.prev`, 'utf8')).data).toEqual(snap1);
    expect(fs.readdirSync(dataDir).filter(name => name.endsWith('.tmp'))).toEqual([]);

    const stale = await api(server, 'PUT', '/api/state', token, { expectedRevision: 0, data: snap1 });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ ok: false, code: 'revision_conflict', currentRevision: 2, expectedRevision: 0 });

    fs.writeFileSync(file, '{corrupt python');
    const corruptState = await api(server, 'GET', '/api/state', token);
    expect(corruptState.status).toBe(422);
    expect(corruptState.json).toMatchObject({ ok: false, status: 'corrupt', dataFile: file });
    const refused = await api(server, 'PUT', '/api/state', token, { expectedRevision: 0, data: snap1 });
    expect(refused.status).toBe(422);
    expect(fs.readFileSync(file, 'utf8')).toBe('{corrupt python');
    const forced = await api(server, 'PUT', '/api/state', token, { expectedRevision: 0, data: snap1, force: true });
    expect(forced.status).toBe(200);
    const backups = fs.readdirSync(dataDir).filter(name => name.startsWith('progress.json.corrupt.'));
    expect(backups.length).toBeGreaterThanOrEqual(1);
    expect(fs.readFileSync(path.join(dataDir, backups[0]!), 'utf8')).toBe('{corrupt python');

    fs.rmSync(file, { force: true });
    expect((await api(server, 'PUT', '/api/state', token, JSON.stringify({ expectedRevision: 0, data: snap1 }), { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect((await api(server, 'PUT', '/api/state', token, '{bad json')).status).toBe(400);
    const oversized = await new Promise<HttpResult>((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: server.ready.port, path: '/api/state', method: 'PUT',
        headers: {
          Host: `127.0.0.1:${server.ready.port}`, 'X-PQ-Token': token,
          'Content-Type': 'application/json', 'Content-Length': String(50 * 1024 * 1024 + 1),
        },
      }, response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk as Buffer));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: ApiJson = EMPTY_API_JSON;
          try { json = JSON.parse(text) as ApiJson; } catch { /* ignore */ }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json });
        });
      });
      req.on('error', reject);
      req.end();
    });
    expect(oversized.status).toBe(413);
  });
});

function rawTcp(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => socket.write(request));
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => { data += chunk; });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
    socket.setTimeout(5000, () => socket.destroy(new Error('raw request timeout')));
  });
}

describe.each(SERVER_KINDS)('hardened local server (%s)', (kind) => {
  const run = kind === 'python' && !PYTHON3 ? it.skip : it;

  run('enforces the 127.0.0.1 Host trust boundary on static and API routes', async () => {
    const server = await startKind(kind, makeTempDir());
    const port = server.ready.port;
    const evilBanks = await httpRequest(server.baseUrl, 'GET', '/banks/_manifest.js', {
      headers: { Host: 'evil.com:1234' },
    });
    expect(evilBanks.status).toBe(403);
    const evilRoot = await httpRequest(server.baseUrl, 'GET', '/index.html', {
      headers: { Host: 'evil.com:1234' },
    });
    expect(evilRoot.status).toBe(403);
    const localApi = await httpRequest(server.baseUrl, 'GET', '/api/health', {
      headers: { Host: `localhost:${port}`, 'X-PQ-Token': server.ready.token },
    });
    expect(localApi.status).toBe(403);
    const localBanks = await httpRequest(server.baseUrl, 'GET', '/banks/_manifest.js', {
      headers: { Host: `localhost:${port}` },
    });
    expect(localBanks.status).toBe(403);
    const localAssets = await httpRequest(server.baseUrl, 'GET', '/assets/style.css', {
      headers: { Host: `localhost:${port}` },
    });
    expect(localAssets.status).toBe(403);
    const localRoot = await httpRequest(server.baseUrl, 'GET', '/?keep=1', {
      headers: { Host: `localhost:${port}` },
    });
    expect(localRoot.status).toBe(302);
    expect(localRoot.headers.location).toBe(`http://127.0.0.1:${port}/?keep=1`);
    const ok = await httpRequest(server.baseUrl, 'GET', '/banks/_manifest.js');
    expect(ok.status).toBe(200);
  });

  run('gates /banks/** by Sec-Fetch-Site/Referer and sets CORP + Referrer-Policy on all responses', async () => {
    const server = await startKind(kind, makeTempDir());
    const port = server.ready.port;
    for (const pathname of ['/', '/assets/style.css', '/banks/_manifest.js']) {
      const res = await httpRequest(server.baseUrl, 'GET', pathname);
      expect(res.status, pathname).toBe(200);
      expect(res.headers['cross-origin-resource-policy'], pathname).toBe('same-origin');
      expect(res.headers['referrer-policy'], pathname).toBe('no-referrer');
    }
    const health = await api(server, 'GET', '/api/health', server.ready.token);
    expect(health.status).toBe(200);
    expect(health.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(health.headers['referrer-policy']).toBe('no-referrer');

    const cases: Array<[Record<string, string>, number]> = [
      [{ 'Sec-Fetch-Site': 'cross-site' }, 403],
      [{ 'Sec-Fetch-Site': 'same-site' }, 403],
      [{ 'Sec-Fetch-Site': 'same-origin' }, 200],
      [{ 'Sec-Fetch-Site': 'none' }, 200],
      [{ Referer: 'https://evil.example/page' }, 403],
      [{ Referer: `http://127.0.0.1:${port}/` }, 200],
      [{ Referer: `http://127.0.0.1:${port + 1}/` }, 403],
    ];
    for (const [headers, expected] of cases) {
      const res = await httpRequest(server.baseUrl, 'GET', '/banks/_manifest.js', { headers });
      expect(res.status, JSON.stringify(headers)).toBe(expected);
    }
  });

  run('rejects non-ASCII token as 403, invalid UTF-8 as 400 and unsafe expectedRevision as 400', async () => {
    const server = await startKind(kind, makeTempDir());
    const token = server.ready.token;
    const nonAscii = await httpRequest(server.baseUrl, 'GET', '/api/state', {
      headers: { 'X-PQ-Token': 'é'.repeat(4) },
    });
    expect(nonAscii.status).toBe(403);

    const invalidUtf8 = await api(server, 'PUT', '/api/state', token, Buffer.from([0x7b, 0xff, 0x7d]));
    expect(invalidUtf8.status).toBe(400);
    expect(invalidUtf8.json.error).toBe('invalid_utf8');

    const overflow = await api(server, 'PUT', '/api/state', token, {
      expectedRevision: Number.MAX_SAFE_INTEGER, data: sampleData(),
    });
    expect(overflow.status).toBe(400);
    expect(overflow.json.error).toBe('invalid_expected_revision');
    expect(fs.existsSync(server.ready.dataFile)).toBe(false);
  });

  const pythonOnlyRun = kind === 'python' && PYTHON3 ? it : it.skip;
  pythonOnlyRun('rejects a negative chunked size with 400 in Python', async () => {
    const server = await startKind(kind, makeTempDir());
    const port = server.ready.port;
    const request = [
      'PUT /api/state HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      `X-PQ-Token: ${server.ready.token}`,
      'Content-Type: application/json',
      'Transfer-Encoding: chunked',
      'Connection: close',
      '',
      '-1',
      'abc',
      '0',
      '',
      '',
    ].join('\r\n');
    const responseText = await rawTcp(port, request);
    expect(responseText).toMatch(/^HTTP\/\d\.\d 400\b/);
    expect(fs.existsSync(server.ready.dataFile)).toBe(false);
  });

  run('persists .session.json (0600), enforces .server.lock and reuses token/port on restart', async () => {
    const dataDir = makeTempDir();
    const first = await startKind(kind, dataDir);
    const sessionFile = path.join(dataDir, '.session.json');
    const lockFile = path.join(dataDir, '.server.lock');
    expect(JSON.parse(fs.readFileSync(sessionFile, 'utf8'))).toEqual({
      token: first.ready.token, port: first.ready.port,
    });
    if (process.platform !== 'win32') expect(fs.statSync(sessionFile).mode & 0o777).toBe(0o600);
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as Record<string, unknown>;
    expect(lock).toMatchObject({ port: first.ready.port, token: first.ready.token });
    expect(typeof lock.pid).toBe('number');
    expect(typeof lock.startedAt).toBe('string');

    const second = spawnSync(kind === 'python' ? PYTHON3! : process.execPath, [
      kind === 'python' ? SERVER_PY : SERVER_MJS, '--port', '0', '--no-open', '--data-dir', dataDir,
    ], { encoding: 'utf8', env: { ...process.env, PQ_NO_OPEN: '1' }, timeout: 15000 });
    expect(second.status, second.stderr).toBe(0);
    const already = /PQ_SERVER_ALREADY_RUNNING (\{[^\n]*\})/.exec(second.stdout);
    expect(already, `${second.stdout}\n${second.stderr}`).toBeTruthy();
    expect(JSON.parse(already![1]!)).toMatchObject({ port: first.ready.port, token: first.ready.token });
    expect((await api(first, 'GET', '/api/health', first.ready.token)).status).toBe(200);

    await first.stop();
    expect(fs.existsSync(lockFile)).toBe(false);

    const restarted = await startServerProcess(
      kind === 'python' ? PYTHON3! : process.execPath,
      [kind === 'python' ? SERVER_PY : SERVER_MJS, '--no-open', '--data-dir', dataDir],
      { env: { ...process.env, PQ_NO_OPEN: '1' } },
    );
    expect(restarted.ready.token).toBe(first.ready.token);
    expect(restarted.ready.port).toBe(first.ready.port);
    expect(JSON.parse(fs.readFileSync(sessionFile, 'utf8'))).toEqual({
      token: first.ready.token, port: first.ready.port,
    });
    await restarted.stop();
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  run('reclaims a stale .server.lock owned by a dead PID', async () => {
    const dataDir = makeTempDir();
    fs.writeFileSync(path.join(dataDir, '.server.lock'), JSON.stringify({
      pid: 999999, port: 1, token: 'f'.repeat(64), startedAt: '2000-01-01T00:00:00.000Z',
    }));
    const server = await startKind(kind, dataDir);
    const lock = JSON.parse(fs.readFileSync(path.join(dataDir, '.server.lock'), 'utf8')) as Record<string, unknown>;
    expect(lock.token).toBe(server.ready.token);
    expect(lock.port).toBe(server.ready.port);
    expect(lock.pid).not.toBe(999999);
    await server.stop();
  });
});

describe('StorageAdapter local-file integration', () => {
  const adapterFor = (server: ServerHandle, env: Record<string, unknown> = {}) => createStorageAdapter({
    localStorage: null,
    indexedDB: null,
    localServer: { baseUrl: server.baseUrl, token: server.ready.token, dataFile: server.ready.dataFile },
    ...env,
  });

  it('uses local-file for atomic idempotent commits, reloads, exports and restores backups', async () => {
    const server = await startNodeServer(makeTempDir());
    const adapter = adapterFor(server);
    await adapter.ready();
    expect(adapter.mode).toBe('local-file');
    expect(adapter.health.backend).toBe('local-file');
    expect(adapter.health.status).toBe('persistent');
    expect(adapter.localDataFile).toBe(server.ready.dataFile);

    const first = attempt(1, { attemptId: 's1:bank::q1' });
    expect(await adapter.commitAnswer({ attempt: first, activeSession: null, sequentialCursors: { c1: 2 } })).toBe(1);
    let state = await api(server, 'GET', '/api/state', server.ready.token);
    expect(state.json.status).toBe('ok');
    expect(state.json.revision).toBe(1);
    expect(state.json.data.stats['bank::q1'].attempts).toBe(1);
    expect(state.json.data.attemptLog).toHaveLength(1);
    expect(state.json.data.sequentialCursors.c1).toBe(2);
    expect(state.json.data.receipts).toContain('s1:bank::q1');
    expect(state.json.data.migration).toBeUndefined();

    expect(await adapter.commitAnswer({
      attempt: { ...first, ts: 9, outcome: 'wrong' }, activeSession: null, sequentialCursors: { c1: 1 },
    })).toBe(0);
    state = await api(server, 'GET', '/api/state', server.ready.token);
    expect(state.json.revision).toBe(2);
    expect(state.json.data.stats['bank::q1'].attempts).toBe(1);
    expect(state.json.data.attemptLog).toHaveLength(1);
    expect(state.json.data.receipts).toContain('s1:bank::q1');

    await adapter.savePrefs({ ...DEFAULT_USER_PREFS, theme: 'dark' });
    await adapter.saveExtraBank(bank('import:local'));
    expect((await adapter.loadPrefs()).theme).toBe('dark');
    expect((await adapter.loadExtraBanks()).map(item => item.bankId)).toEqual(['import:local']);

    const exported = await adapter.exportBackup();
    expect(exported.stats['bank::q1'].attempts).toBe(1);
    const restored = await adapter.importBackup(backupPayload(), { mode: 'replace' });
    expect(restored.ok).toBe(true);
    expect(restored.restoredStats).toBe(1);
    expect((await adapter.loadStats())['bank::q1'].attempts).toBe(5);
    expect((await adapter.loadPrefs()).theme).toBe('dark');
    expect((await adapter.loadExtraBanks()).map(item => item.bankId)).toEqual(['import:restored']);

    const reloaded = adapterFor(server);
    const data = await reloaded.loadData();
    expect(data.stats['bank::q1'].attempts).toBe(5);
    expect(data.prefs.theme).toBe('dark');
    expect(data.extraBanks.map(item => item.bankId)).toEqual(['import:restored']);
    expect(reloaded.health.status).toBe('persistent');
    expect(JSON.parse(fs.readFileSync(server.ready.dataFile, 'utf8')).schemaVersion).toBe(2);
  });

  it('treats external revision changes as conflicts and never overwrites newer disk data', async () => {
    const server = await startNodeServer(makeTempDir());
    const adapter = adapterFor(server);
    await adapter.ready();
    expect(await adapter.commitAnswer({ attempt: attempt(1, { attemptId: 'a1' }), activeSession: null, sequentialCursors: {} })).toBe(1);

    const externalData = sampleData({
      stats: { external: { attempts: 9 } }, prefs: { ...DEFAULT_USER_PREFS, theme: 'warm' },
    });
    const external = await api(server, 'PUT', '/api/state', server.ready.token, { expectedRevision: 1, data: externalData });
    expect(external.status).toBe(200);
    expect(external.json.revision).toBe(2);
    const diskBefore = fs.readFileSync(server.ready.dataFile, 'utf8');

    await expect(adapter.commitAnswer({ attempt: attempt(2, { attemptId: 'a2' }), activeSession: null, sequentialCursors: {} }))
      .rejects.toBeInstanceOf(StorageWriteError);
    expect(adapter.health.status).toBe('degraded');
    expect(adapter.health.lastError).toBe(LOCAL_FILE_MESSAGES.conflict);
    expect(fs.readFileSync(server.ready.dataFile, 'utf8')).toBe(diskBefore);

    await expect(adapter.savePrefs({ ...DEFAULT_USER_PREFS, theme: 'dark' })).rejects.toMatchObject({ reason: 'version_conflict' });
    const retry = await adapter.retryLocalServer();
    expect(retry.ok).toBe(false);
    expect(retry.reason).toBe('conflict');
    expect(adapter.health.status).toBe('degraded');
    expect(fs.readFileSync(server.ready.dataFile, 'utf8')).toBe(diskBefore);
    const disk = JSON.parse(diskBefore);
    expect(disk.revision).toBe(2);
    expect(disk.data.stats.external.attempts).toBe(9);
  });

  it('validates pq_token format, probes candidates before storing, and strips it from the address bar', () => {
    const session = new FakeLocalStorage();
    const calls: string[] = [];
    const validToken = 'a'.repeat(64);
    const candidateToken = 'b'.repeat(64);
    const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const previousHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
    let search = `?pq_token=${candidateToken}&keep=1`;
    const setLocation = (hostname: string, protocol: string, host: string, origin: string, pathname = '/index.html') => {
      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: { hostname, protocol, host, origin, search, pathname, hash: '#top' },
      });
    };
    Object.defineProperty(globalThis, 'history', {
      configurable: true,
      value: { replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => { calls.push(String(url)); } },
    });
    try {
      setLocation('127.0.0.1', 'http:', '127.0.0.1:18923', 'http://127.0.0.1:18923');
      expect(detectLocalServerSession({ sessionStorage: session })).toMatchObject({
        baseUrl: 'http://127.0.0.1:18923', token: candidateToken,
        candidateToken, storedToken: null,
      });
      // 候选 token 在验证成功前不会写入 sessionStorage。
      expect(session.getItem('pq_local_token:127.0.0.1:18923')).toBeNull();
      expect(calls).toEqual(['/index.html?keep=1#top']);

      session.setItem('pq_local_token:127.0.0.1:18923', validToken);
      search = '?pq_token=bogus&keep=1';
      setLocation('127.0.0.1', 'http:', '127.0.0.1:18923', 'http://127.0.0.1:18923');
      expect(detectLocalServerSession({ sessionStorage: session })).toMatchObject({
        baseUrl: 'http://127.0.0.1:18923', token: validToken,
      });
      expect(session.getItem('pq_local_token:127.0.0.1:18923')).toBe(validToken);
      expect(calls).toEqual(['/index.html?keep=1#top', '/index.html?keep=1#top']);

      search = '';
      setLocation('127.0.0.1', 'http:', '127.0.0.1:18923', 'http://127.0.0.1:18923');
      expect(detectLocalServerSession({ sessionStorage: session })).toMatchObject({
        baseUrl: 'http://127.0.0.1:18923', token: validToken,
      });

      search = `?pq_token=${candidateToken}`;
      setLocation('example.github.io', 'https:', 'example.github.io', 'https://example.github.io', '/');
      expect(detectLocalServerSession({ sessionStorage: session })).toBeNull();
      expect(calls).toHaveLength(2);
    } finally {
      if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
      else Reflect.deleteProperty(globalThis, 'location');
      if (previousHistory) Object.defineProperty(globalThis, 'history', previousHistory);
      else Reflect.deleteProperty(globalThis, 'history');
    }
  });

  it('takeUrlLocalToken strips synchronously and rejects non-hex format', () => {
    const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const previousHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
    const calls: string[] = [];
    let search = '?pq_token=bogus&x=1';
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { hostname: '127.0.0.1', protocol: 'http:', host: '127.0.0.1:18923',
        origin: 'http://127.0.0.1:18923', get search() { return search; }, pathname: '/', hash: '' },
    });
    Object.defineProperty(globalThis, 'history', {
      configurable: true,
      value: { replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => { calls.push(String(url)); } },
    });
    try {
      expect(takeUrlLocalToken()).toBeNull();
      expect(calls).toEqual(['/?x=1']);
      search = `?pq_token=${'c'.repeat(64)}`;
      expect(takeUrlLocalToken()).toBe('c'.repeat(64));
      expect(calls).toEqual(['/?x=1', '/']);
    } finally {
      if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
      else Reflect.deleteProperty(globalThis, 'location');
      if (previousHistory) Object.defineProperty(globalThis, 'history', previousHistory);
      else Reflect.deleteProperty(globalThis, 'history');
    }
  });

  it('degrades with disconnect advice when the server process stops', async () => {
    const server = await startNodeServer(makeTempDir());
    const adapter = adapterFor(server);
    await adapter.ready();
    expect(await adapter.commitAnswer({ attempt: attempt(1, { attemptId: 'kill-1' }), activeSession: null, sequentialCursors: {} })).toBe(1);
    const fileBefore = fs.readFileSync(server.ready.dataFile, 'utf8');
    await server.stop();
    await expect(adapter.savePrefs({ ...DEFAULT_USER_PREFS, theme: 'dark' })).rejects.toMatchObject({ reason: 'backend_unavailable' });
    expect(adapter.health.status).toBe('degraded');
    expect(adapter.health.lastError).toBe(LOCAL_FILE_MESSAGES.disconnected);
    expect(fs.readFileSync(server.ready.dataFile, 'utf8')).toBe(fileBefore);
    const retry = await adapter.retryLocalServer();
    expect(retry.ok).toBe(false);
    expect(retry.reason).toBe('disconnected');
  });

  it('degrades on disconnect, keeps memory safe, and resyncs after retry when revision still matches', async () => {
    const server = await startNodeServer(makeTempDir());
    let offline = false;
    const fetchImpl: FetchLike = async (input, init) => {
      if (offline) throw new TypeError('network down');
      return fetch(input, init as RequestInit);
    };
    const adapter = createStorageAdapter({
      localStorage: null,
      indexedDB: null,
      localServer: { baseUrl: server.baseUrl, token: server.ready.token, fetchImpl },
    });
    await adapter.ready();
    expect(await adapter.commitAnswer({ attempt: attempt(1, { attemptId: 'offline-1' }), activeSession: null, sequentialCursors: {} })).toBe(1);

    offline = true;
    await expect(adapter.savePrefs({ ...DEFAULT_USER_PREFS, theme: 'dark' })).rejects.toMatchObject({ reason: 'backend_unavailable' });
    expect(adapter.health.status).toBe('degraded');
    expect(adapter.health.lastError).toBe(LOCAL_FILE_MESSAGES.disconnected);
    expect(adapter.health.lastError).toContain('本地硬盘持久化服务已断开，当前修改仅暂存在内存中');
    const failedRetry = await adapter.retryLocalServer();
    expect(failedRetry.ok).toBe(false);
    expect(failedRetry.reason).toBe('disconnected');
    expect(adapter.health.status).toBe('degraded');

    offline = false;
    const retry = await adapter.retryLocalServer();
    expect(retry.ok).toBe(true);
    expect(adapter.health.status).toBe('persistent');
    expect(adapter.health.lastError).toBeNull();
    const data = await adapter.loadData();
    const synced = await adapter.syncSnapshot({ ...data, prefs: { ...data.prefs, theme: 'dark' } });
    expect(synced).toBeUndefined();
    const state = await api(server, 'GET', '/api/state', server.ready.token);
    expect(state.json.revision).toBe(2);
    expect(state.json.data.prefs.theme).toBe('dark');
    expect(state.json.data.stats['bank::q1'].attempts).toBe(1);
  });

  it('bootstraps browser storage into missing disk once and keeps disk authoritative afterwards', async () => {
    const server = await startNodeServer(makeTempDir());
    const ls = new FakeLocalStorage();
    const browserSnapshotText = JSON.stringify({
      version: 2,
      data: {
        stats: { 'bank::q1': createQuestionRecord({ attempts: 4, rightCount: 3, note: '浏览器旧进度' }) },
        prefs: { ...DEFAULT_USER_PREFS, theme: 'dark', dailyGoal: 35 },
        extraBanks: [bank('import:browser')],
        attemptLog: [],
        sequentialCursors: { 'bank::c': 2 },
      },
    });
    ls.setItem(STORAGE_KEYS.snapshot, browserSnapshotText);
    const adapter = createStorageAdapter({
      localStorage: ls,
      indexedDB: null,
      localServer: { baseUrl: server.baseUrl, token: server.ready.token },
    });
    await adapter.ready();
    expect(adapter.mode).toBe('local-file');
    expect(adapter.health.status).toBe('persistent');
    expect(adapter.bootstrappedFromBrowser).toBe(true);
    expect(adapter.takeBootstrapNotice()).toBe(LOCAL_BOOTSTRAP_NOTICE);
    expect(adapter.takeBootstrapNotice()).toBeNull();
    expect(adapter.localDataFile).toBe(server.ready.dataFile);

    const state = await api(server, 'GET', '/api/state', server.ready.token);
    expect(state.json).toMatchObject({ ok: true, status: 'ok', revision: 1 });
    expect(state.json.data.stats['bank::q1'].attempts).toBe(4);
    expect(state.json.data.prefs.theme).toBe('dark');
    expect(state.json.data.prefs.dailyGoal).toBe(35);
    expect(state.json.data.extraBanks.map((item: Bank) => item.bankId)).toEqual(['import:browser']);
    expect(ls.getItem(STORAGE_KEYS.snapshot)).toBe(browserSnapshotText);
    expect((await adapter.loadData()).stats['bank::q1'].note).toBe('浏览器旧进度');

    // Disk now has revision 1: browser storage must never overwrite it.
    ls.setItem(STORAGE_KEYS.snapshot, JSON.stringify({
      version: 2,
      data: {
        stats: { 'bank::q1': createQuestionRecord({ attempts: 99, note: '不应覆盖' }) },
        prefs: { ...DEFAULT_USER_PREFS, theme: 'light' },
      },
    }));
    const second = createStorageAdapter({
      localStorage: ls,
      indexedDB: null,
      localServer: { baseUrl: server.baseUrl, token: server.ready.token },
    });
    await second.ready();
    expect(second.bootstrappedFromBrowser).toBe(false);
    expect(second.takeBootstrapNotice()).toBeNull();
    expect((await second.loadData()).stats['bank::q1'].attempts).toBe(4);
    const after = await api(server, 'GET', '/api/state', server.ready.token);
    expect(after.json.revision).toBe(1);
    expect(after.json.data.stats['bank::q1'].attempts).toBe(4);

    // No browser data -> disk stays missing and no notice is produced.
    const emptyServer = await startNodeServer(makeTempDir());
    const empty = createStorageAdapter({
      localStorage: new FakeLocalStorage(),
      indexedDB: null,
      localServer: { baseUrl: emptyServer.baseUrl, token: emptyServer.ready.token },
    });
    await empty.ready();
    expect(empty.bootstrappedFromBrowser).toBe(false);
    expect(empty.takeBootstrapNotice()).toBeNull();
    expect(fs.existsSync(emptyServer.ready.dataFile)).toBe(false);
    const emptyState = await api(emptyServer, 'GET', '/api/state', emptyServer.ready.token);
    expect(emptyState.json).toMatchObject({ ok: true, status: 'missing', revision: 0, data: null });
  });

  it('enters corrupt mode on invalid disk without overwriting the file', async () => {
    const dataDir = makeTempDir();
    const file = path.join(dataDir, 'progress.json');
    fs.writeFileSync(file, '{corrupt!');
    const server = await startNodeServer(dataDir);
    const adapter = createStorageAdapter({
      localStorage: null,
      indexedDB: null,
      localServer: { baseUrl: server.baseUrl, token: server.ready.token },
    });
    await expect(adapter.ready()).rejects.toThrow();
    expect(adapter.mode).toBe('local-file');
    expect(adapter.health.backend).toBe('local-file');
    expect(adapter.health.status).toBe('corrupt');
    expect(fs.readFileSync(file, 'utf8')).toBe('{corrupt!');
    await expect(adapter.saveStats({})).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('{corrupt!');
    const raw = await adapter.exportRaw();
    expect(raw.backend).toBe('local-file');
    expect(raw.data).toMatchObject({ backend: 'local-file', status: 'corrupt' });
  });

  it('keeps file:// / non-local-server selection unchanged (memory & localStorage)', async () => {
    const ls = new FakeLocalStorage();
    const adapter = createStorageAdapter({ localStorage: ls, indexedDB: null });
    expect(adapter.mode).toBe('localstorage');
    await adapter.saveStats({ 'bank::q1': createQuestionRecord({ attempts: 2 }) });
    expect(adapter.mode).toBe('localstorage');
    expect(adapter.health.status).toBe('persistent');
    const memory = createStorageAdapter({ localStorage: null, indexedDB: null });
    expect(memory.mode).toBe('memory');
    expect(await memory.loadStats()).toEqual({});
    expect(memory.health.status).toBe('degraded');
  });

  it('stays on local-file in unauthorized degraded state and preserves the stored token', async () => {
    const server = await startNodeServer(makeTempDir());
    const ls = new FakeLocalStorage();
    const sessionStorage = new FakeLocalStorage();
    const tokenKey = `pq_local_token:127.0.0.1:${server.ready.port}`;
    const adapter = createStorageAdapter({
      localStorage: ls,
      indexedDB: null,
      localServer: { baseUrl: server.baseUrl, token: 'wrong-token', tokenKey, sessionStorage },
      sessionStorage,
    });
    sessionStorage.setItem(tokenKey, 'wrong-token');
    await adapter.ready();
    expect(adapter.mode).toBe('local-file');
    expect(adapter.health.backend).toBe('local-file');
    expect(adapter.health.status).toBe('degraded');
    expect(adapter.health.localErrorReason).toBe('unauthorized');
    expect(adapter.health.lastError).toBe(LOCAL_FILE_MESSAGES.unauthorized);
    expect(adapter.health.lastError).toContain('请通过「开始刷题」重新打开');
    expect(sessionStorage.getItem(tokenKey)).toBe('wrong-token');
    await expect(adapter.loadStats()).rejects.toThrow();
    expect(adapter.mode).toBe('local-file');
  });

  it('does not fall back to browser storage when probing 127.0.0.1 with a token fails', async () => {
    const server = await startNodeServer(makeTempDir());
    await server.stop();
    const ls = new FakeLocalStorage();
    ls.setItem(STORAGE_KEYS.snapshot, JSON.stringify({ version: 2, data: { stats: {}, prefs: DEFAULT_USER_PREFS } }));
    const sessionStorage = new FakeLocalStorage();
    const token = 'd'.repeat(64);
    const tokenKey = `pq_local_token:127.0.0.1:${server.ready.port}`;
    sessionStorage.setItem(tokenKey, token);
    const adapter = createStorageAdapter({
      localStorage: ls,
      indexedDB: null,
      localServer: { baseUrl: server.baseUrl, token, tokenKey, sessionStorage },
      sessionStorage,
    });
    await adapter.ready();
    expect(adapter.mode).toBe('local-file');
    expect(adapter.health.backend).toBe('local-file');
    expect(adapter.health.status).toBe('degraded');
    expect(adapter.health.localErrorReason).toBe('disconnected');
    expect(adapter.health.lastError).toBe(LOCAL_FILE_MESSAGES.disconnected);
    expect(sessionStorage.getItem(tokenKey)).toBe(token);
    await expect(adapter.loadStats()).rejects.toThrow();
    expect(adapter.mode).toBe('local-file');
  });

  it('keeps an existing valid sessionStorage token when a URL candidate token fails auth', async () => {
    const server = await startNodeServer(makeTempDir());
    const sessionStorage = new FakeLocalStorage();
    const tokenKey = `pq_local_token:127.0.0.1:${server.ready.port}`;
    const badToken = server.ready.token === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
    sessionStorage.setItem(tokenKey, server.ready.token);
    const adapter = createStorageAdapter({
      localStorage: null,
      indexedDB: null,
      localServer: {
        baseUrl: server.baseUrl, token: badToken, candidateToken: badToken,
        storedToken: server.ready.token, tokenKey, sessionStorage,
      },
      sessionStorage,
    });
    await adapter.ready();
    expect(adapter.mode).toBe('local-file');
    expect(adapter.health.status).toBe('persistent');
    expect(sessionStorage.getItem(tokenKey)).toBe(server.ready.token);

    const goodSession = new FakeLocalStorage();
    const second = createStorageAdapter({
      localStorage: null,
      indexedDB: null,
      localServer: {
        baseUrl: server.baseUrl, token: server.ready.token, candidateToken: server.ready.token,
        storedToken: badToken, tokenKey, sessionStorage: goodSession,
      },
      sessionStorage: goodSession,
    });
    await second.ready();
    expect(second.health.status).toBe('persistent');
    expect(goodSession.getItem(tokenKey)).toBe(server.ready.token);
  });

  it('marks degraded on request timeout using AbortController', async () => {
    const fetchImpl: FetchLike = (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
    const adapter = createStorageAdapter({
      localStorage: new FakeLocalStorage(),
      indexedDB: null,
      localServer: {
        baseUrl: 'http://127.0.0.1:18923', token: 'a'.repeat(64), fetchImpl, requestTimeoutMs: 20,
      },
    });
    await adapter.ready();
    expect(adapter.mode).toBe('local-file');
    expect(adapter.health.status).toBe('degraded');
    expect(adapter.health.localErrorReason).toBe('disconnected');
    expect(adapter.health.lastError).toBe(LOCAL_FILE_MESSAGES.timeout);
  });

  it('dump() preserves unsupported_version status for future disk schema', async () => {
    const dataDir = makeTempDir();
    const file = path.join(dataDir, 'progress.json');
    fs.writeFileSync(file, JSON.stringify({
      schemaVersion: 99, revision: 3, updatedAt: '2026-01-01T00:00:00.000Z', data: { future: true },
    }));
    const server = await startNodeServer(dataDir);
    const adapter = adapterFor(server);
    await expect(adapter.ready()).rejects.toThrow();
    expect(adapter.mode).toBe('local-file');
    const raw = await adapter.exportRaw();
    expect(raw.backend).toBe('local-file');
    expect(raw.data).toMatchObject({ backend: 'local-file', status: 'unsupported_version' });
  });

  it('never lowers revision to 0 when a read observes a deleted progress file', async () => {
    const server = await startNodeServer(makeTempDir());
    const backend = new LocalServerStorageBackend({ baseUrl: server.baseUrl, token: server.ready.token });
    await backend.transaction([], false, () => ({ result: null }));
    await backend.transaction([], true, () => ({ result: null, set: { stats: {} } }));
    expect(backend.revision).toBe(1);
    fs.rmSync(server.ready.dataFile, { force: true });

    await expect(backend.transaction([], false, () => ({ result: null }))).rejects.toBeInstanceOf(LocalServerError);
    expect(backend.revision).toBe(1);
    expect(backend.diverged).toBe(true);
    expect(fs.existsSync(server.ready.dataFile)).toBe(false);

    const adapter = adapterFor(server);
    await adapter.ready();
    expect(backend.revision).toBe(1);
  });

  it('hasBrowserProgress ignores default prefs and requires substantive progress', () => {
    const defaults = {
      stats: {}, prefs: { ...DEFAULT_USER_PREFS }, attemptLog: [], sequentialCursors: {},
      extraBanks: [], receipts: [], activeSession: null,
    } as Record<string, unknown>;
    expect(hasBrowserProgress(defaults)).toBe(false);
    expect(hasBrowserProgress({ ...defaults, stats: { 'bank::q1': createQuestionRecord({ attempts: 1 }) } })).toBe(true);
    expect(hasBrowserProgress({ ...defaults, attemptLog: [attempt(1)] })).toBe(true);
    expect(hasBrowserProgress({ ...defaults, extraBanks: [bank('import:x')] })).toBe(true);
    expect(hasBrowserProgress({ ...defaults, sequentialCursors: { c: 1 } })).toBe(true);
  });

  it('refuses in-place recovery if startup never loaded an existing non-empty disk revision', async () => {
    const dataDir = makeTempDir();
    const server1 = await startNodeServer(dataDir);
    const seedAdapter = adapterFor(server1);
    await seedAdapter.saveStats({ 'bank::q1': createQuestionRecord({ attempts: 5, rightCount: 4 }) });
    const port = server1.ready.port;
    const token = server1.ready.token;
    await server1.stop();

    // Open page while server is down -> unsynced degraded local-file backend
    const adapter = createStorageAdapter({
      localStorage: null,
      indexedDB: null,
      localServer: { baseUrl: `http://127.0.0.1:${port}`, token },
    });
    await adapter.ready();
    expect(adapter.health.status).toBe('degraded');
    expect(adapter.health.localErrorReason).toBe('disconnected');

    // Restart server on same dataDir (reuses port & token)
    const server2 = await startNodeServer(dataDir, ['--port', String(port)]);
    expect(server2.ready.token).toBe(token);

    // Retry must report conflict (requiring reload) rather than allowing empty memory to overwrite revision 1!
    const recovery = await adapter.retryLocalServer();
    expect(recovery.ok).toBe(false);
    expect(recovery.reason).toBe('conflict');
    expect(adapter.health.localErrorReason).toBe('revision_conflict');
    // Verify disk data is untouched
    const verifyAdapter = adapterFor(server2);
    const onDisk = await verifyAdapter.loadStats();
    expect(onDisk['bank::q1']?.attempts).toBe(5);
  });
});
