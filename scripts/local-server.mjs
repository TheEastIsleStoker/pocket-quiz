#!/usr/bin/env node
/**
 * Pocket Quiz V2.0 — 零依赖本地持久化服务（Node ESM，无 npm 运行依赖）
 *
 * 设计边界：
 *  - 仅监听 127.0.0.1，启动时生成 32 字节随机 hex token。
 *  - 静态文件仅允许 /、/index.html、/assets/**、/banks/**（禁止 data/.git/src/scripts/tests/node_modules/package.json 与点文件）。
 *  - /api/* 必须同时通过 Host、Origin（若存在）与 X-PQ-Token（timingSafeEqual）校验。
 *  - 进度文件 data/progress.json 采用 { schemaVersion: 2, revision, updatedAt, data } 信封；
 *    写入串行化、乐观并发（expectedRevision / 409）、损坏保护（422，force 前先备份）、临时文件 + fsync + rename 原子落盘。
 *  - GET/PUT/POST /api/state 与 /api/commit 行为一致（/api/commit 作为兼容别名）。
 *
 * 用法：
 *   node scripts/local-server.mjs [--port <number>] [--no-open] [--data-dir <path>]
 *   --no-open 时在 stdout 输出单行：PQ_SERVER_READY {"url","port","token","dataFile"}
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATIC_ROOT = fs.realpathSync(path.resolve(__dirname, '..'));
const DEFAULT_PORT = 18923;
const SCHEMA_VERSION = 2;
const MAX_BODY = 25 * 1024 * 1024;
const HOST = '127.0.0.1';
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const SESSION_FILE_NAME = '.session.json';
const LOCK_FILE_NAME = '.server.lock';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
};

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = { port: undefined, open: true, dataDir: path.join(STATIC_ROOT, 'data') };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-open') {
      options.open = false;
      continue;
    }
    if (arg === '--port' || arg.startsWith('--port=')) {
      const raw = arg === '--port' ? argv[++i] : arg.slice('--port='.length);
      if (raw === undefined || !/^\d+$/.test(raw)) fail('--port 需要一个 0-65535 的整数端口');
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed > 65535) fail('--port 需要一个 0-65535 的整数端口');
      options.port = parsed;
      continue;
    }
    if (arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      const raw = arg === '--data-dir' ? argv[++i] : arg.slice('--data-dir='.length);
      if (raw === undefined || raw === '') fail('--data-dir 需要一个目录路径');
      options.dataDir = path.resolve(raw);
      continue;
    }
    fail(`未知参数：${arg}`);
  }
  if (process.env.PQ_NO_OPEN) options.open = false;
  return options;
}

const options = parseArgs(process.argv.slice(2));
const dataDir = options.dataDir;
const dataFile = path.join(dataDir, 'progress.json');
const sessionFile = path.join(dataDir, SESSION_FILE_NAME);
const lockFile = path.join(dataDir, LOCK_FILE_NAME);

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetry(from, to) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = error && error.code;
      if (attempt < 4 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        sleepSync(10 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
}

function writeFileAtomic0600(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
    fs.closeSync(fd);
    fd = undefined;
    renameWithRetry(tmp, file);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
    }
    try {
      const dirFd = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch {
      // Directory fsync is unsupported on some platforms/filesystems.
    }
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

function readSessionFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    if (!isPlainObject(parsed)) return null;
    const token = typeof parsed.token === 'string' && TOKEN_PATTERN.test(parsed.token) ? parsed.token : null;
    const port = Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535 ? parsed.port : null;
    if (!token && port === null) return null;
    return { token, port };
  } catch {
    return null;
  }
}

function readLockFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

function acquireServerLock() {
  fs.mkdirSync(dataDir, { recursive: true });
  const startedAt = new Date().toISOString();
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, port: 0, token, startedAt }), 'utf8');
        fs.fsyncSync(fd);
        if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
      } finally {
        fs.closeSync(fd);
      }
      return { acquired: true, startedAt };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      const existing = readLockFile();
      if (existing && pidAlive(existing.pid)) {
        if ((!Number.isInteger(existing.port) || existing.port <= 0) && attempt < 4) {
          sleepSync(80);
          continue;
        }
        return { acquired: false, existing };
      }
      if (!existing) {
        try {
          const age = Date.now() - fs.statSync(lockFile).mtimeMs;
          if (age < 2000 && attempt < 4) {
            sleepSync(50);
            continue;
          }
        } catch {
          continue;
        }
      }
      try { fs.unlinkSync(lockFile); } catch (unlinkError) {
        if (!unlinkError || unlinkError.code !== 'ENOENT') throw unlinkError;
      }
    }
  }
  throw new Error('无法获取本地服务锁文件，请稍后重试。');
}

let lockOwned = false;
function releaseServerLock() {
  if (!lockOwned) return;
  lockOwned = false;
  try { fs.unlinkSync(lockFile); } catch { /* already removed */ }
}

const persistedSession = readSessionFile();
const token = persistedSession?.token ?? crypto.randomBytes(32).toString('hex');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidRevision(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidExpectedRevision(value) {
  return isValidRevision(value) && value < Number.MAX_SAFE_INTEGER;
}

function isValidUpdatedAt(value) {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function readDisk() {
  let text;
  try {
    text = fs.readFileSync(dataFile, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { status: 'missing', revision: 0, updatedAt: null, data: null };
    }
    return { status: 'corrupt', revision: 0, updatedAt: null, data: null, error: `无法读取进度文件：${error.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { status: 'corrupt', revision: 0, updatedAt: null, data: null, error: `进度文件不是有效的 JSON：${error.message}` };
  }
  const revision = isValidRevision(parsed && parsed.revision) ? parsed.revision : 0;
  const updatedAt = parsed && isValidUpdatedAt(parsed.updatedAt) ? parsed.updatedAt : null;
  if (!isPlainObject(parsed)) {
    return { status: 'corrupt', revision: 0, updatedAt: null, data: null, error: '进度文件格式无效：根节点必须是对象' };
  }
  if (typeof parsed.schemaVersion === 'number' && !Number.isFinite(parsed.schemaVersion)) {
    return { status: 'corrupt', revision, updatedAt, data: null, error: '进度文件 schemaVersion 无效' };
  }
  if (typeof parsed.schemaVersion === 'number' && parsed.schemaVersion > SCHEMA_VERSION) {
    return {
      status: 'unsupported_version', revision, updatedAt, data: null,
      error: `不支持的进度文件版本 v${parsed.schemaVersion}（当前仅支持 v${SCHEMA_VERSION}），已停止写入以保护原文件`,
    };
  }
  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    return { status: 'corrupt', revision, updatedAt, data: null, error: `进度文件 schemaVersion 必须为 ${SCHEMA_VERSION}` };
  }
  if (!isValidRevision(parsed.revision)) {
    return { status: 'corrupt', revision: 0, updatedAt, data: null, error: '进度文件 revision 必须是非负整数' };
  }
  if (!isValidUpdatedAt(parsed.updatedAt)) {
    return { status: 'corrupt', revision, updatedAt: null, data: null, error: '进度文件 updatedAt 必须是字符串或数字' };
  }
  if (!isPlainObject(parsed.data)) {
    return { status: 'corrupt', revision, updatedAt, data: null, error: '进度文件 data 必须是对象' };
  }
  return { status: 'ok', revision: parsed.revision, updatedAt: parsed.updatedAt, data: parsed.data };
}

let writeQueue = Promise.resolve();
function enqueueWrite(task) {
  const result = writeQueue.then(task);
  writeQueue = result.then(() => undefined, () => undefined);
  return result;
}

function backupCorruptFile(status) {
  const stamp = String(Date.now());
  const suffix = status === 'unsupported_version' ? 'future' : 'corrupt';
  let target = `${dataFile}.${suffix}.${stamp}`;
  for (let index = 1; fs.existsSync(target); index++) target = `${dataFile}.${suffix}.${stamp}-${index}`;
  try {
    fs.copyFileSync(dataFile, target, fs.constants.COPYFILE_EXCL);
    return { ok: true, target };
  } catch (error) {
    return { ok: false, error: `无法备份原进度文件：${error.message}` };
  }
}

function backupPrevFile() {
  const prev = `${dataFile}.prev`;
  const tmp = `${prev}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    const content = fs.readFileSync(dataFile);
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
    fs.closeSync(fd);
    fd = undefined;
    renameWithRetry(tmp, prev);
  } catch {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    // Rolling .prev copy is best-effort; the commit itself must still proceed atomically.
  }
}

function writeAtomic(nextRevision, data, updatedAt) {
  fs.mkdirSync(dataDir, { recursive: true });
  const envelope = JSON.stringify({ schemaVersion: SCHEMA_VERSION, revision: nextRevision, updatedAt, data });
  const tmp = `${dataFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, envelope, 'utf8');
    fs.fsyncSync(fd);
    if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
    fs.closeSync(fd);
    fd = undefined;
    renameWithRetry(tmp, dataFile);
    try {
      const dirFd = fs.openSync(dataDir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch {
      // Directory fsync is unsupported on some platforms/filesystems.
    }
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

function commitState({ expectedRevision, data, force }) {
  return enqueueWrite(() => {
    const disk = readDisk();
    let currentRevision = expectedRevision;
    let nextRevision = expectedRevision + 1;
    if (disk.status === 'ok') {
      currentRevision = disk.revision;
      if (currentRevision !== expectedRevision && !force) {
        return {
          status: 409,
          body: {
            ok: false, code: 'revision_conflict', currentRevision, expectedRevision,
            message: '本地进度文件已被其他页面或程序更新，请刷新后重试。',
          },
        };
      }
      nextRevision = currentRevision + 1;
    } else if (disk.status === 'missing') {
      currentRevision = 0;
      if (expectedRevision !== 0 && !force) {
        return {
          status: 409,
          body: {
            ok: false, code: 'revision_conflict', currentRevision, expectedRevision,
            message: '本地进度文件尚未建立，revision 不匹配。',
          },
        };
      }
      nextRevision = expectedRevision + 1;
    } else {
      if (!force) {
        return {
          status: 422,
          body: { ok: false, status: disk.status, error: disk.error, dataFile },
        };
      }
      const backup = backupCorruptFile(disk.status);
      if (!backup.ok) {
        return { status: 500, body: { ok: false, error: backup.error, dataFile } };
      }
      nextRevision = expectedRevision + 1;
    }

    if (!Number.isSafeInteger(nextRevision) || nextRevision > Number.MAX_SAFE_INTEGER) {
      return {
        status: 409,
        body: {
          ok: false, code: 'revision_conflict', currentRevision, expectedRevision,
          message: '本地进度 revision 已达到安全上限，无法继续递增。',
        },
      };
    }

    if (disk.status === 'ok') backupPrevFile();
    const updatedAt = new Date().toISOString();
    try {
      writeAtomic(nextRevision, data, updatedAt);
    } catch (error) {
      return { status: 500, body: { ok: false, error: `写入进度文件失败：${error.message}`, dataFile } };
    }
    return { status: 200, body: { ok: true, revision: nextRevision, updatedAt } };
  });
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(payload);
}

function sendText(res, status, text, extraHeaders = {}) {
  const payload = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(payload);
}

function sendRedirect(res, location) {
  res.writeHead(302, {
    Location: location,
    'Content-Length': 0,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
  });
  res.end();
}

/** Decode and reject traversal, null bytes, backslashes and dotfile segments (including double-encoded forms). */
function sanitizePath(reqUrl) {
  if (typeof reqUrl !== 'string' || !reqUrl.startsWith('/')) return null;
  const rawPath = reqUrl.split(/[?#]/, 1)[0];
  if (rawPath.includes('\0') || rawPath.includes('\\') || /%00|%5c/i.test(rawPath)) return null;
  let decoded = rawPath;
  for (let pass = 0; pass < 2; pass++) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (decoded.includes('\0') || decoded.includes('\\')) return null;
    if (decoded.split('/').some(segment => segment === '.' || segment === '..')) return null;
    if (!decoded.includes('%')) break;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  if (decoded.split('/').some(segment => segment.startsWith('.'))) return null;
  return decoded;
}

function isBlockedStatic(pathname) {
  if (pathname === '/data' || pathname.startsWith('/data/')) return true;
  if (pathname === '/package.json' || pathname === '/package-lock.json') return true;
  return ['/src', '/scripts', '/tests', '/node_modules', '/.git'].some(prefix =>
    pathname === prefix || pathname.startsWith(`${prefix}/`));
}

function contentTypeFor(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function handleStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendText(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
  }
  if (pathname.startsWith('/banks/')) {
    const secFetchSite = req.headers['sec-fetch-site'];
    if (secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return sendText(res, 403, 'Forbidden');
    }
    const referer = req.headers.referer;
    if (referer !== undefined) {
      let ok = false;
      try { ok = new URL(referer).origin === `http://${HOST}:${port}`; } catch { ok = false; }
      if (!ok) return sendText(res, 403, 'Forbidden');
    }
  }
  if (isBlockedStatic(pathname)) return sendText(res, 403, 'Forbidden');
  let base;
  let relative;
  if (pathname === '/' || pathname === '/index.html') {
    base = STATIC_ROOT;
    relative = 'index.html';
  } else if (pathname.startsWith('/assets/')) {
    base = path.join(STATIC_ROOT, 'assets');
    relative = pathname.slice('/assets/'.length);
  } else if (pathname.startsWith('/banks/')) {
    base = path.join(STATIC_ROOT, 'banks');
    relative = pathname.slice('/banks/'.length);
  } else {
    return sendText(res, 404, 'Not Found');
  }
  if (!relative || relative.endsWith('/')) return sendText(res, 404, 'Not Found');

  let baseReal;
  try {
    baseReal = fs.realpathSync(base);
    if (!fs.statSync(baseReal).isDirectory()) return sendText(res, 404, 'Not Found');
  } catch {
    return sendText(res, 404, 'Not Found');
  }
  const candidate = path.resolve(baseReal, relative);
  if (candidate === baseReal || !candidate.startsWith(baseReal + path.sep)) return sendText(res, 403, 'Forbidden');
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    return sendText(res, 404, 'Not Found');
  }
  if (real === baseReal || !real.startsWith(baseReal + path.sep)) return sendText(res, 403, 'Forbidden');
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    return sendText(res, 404, 'Not Found');
  }
  if (!stat.isFile()) return sendText(res, 404, 'Not Found');

  res.writeHead(200, {
    'Content-Type': contentTypeFor(real),
    'Content-Length': stat.size,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
  });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(real);
  stream.on('error', () => { res.destroy(); });
  res.on('close', () => { stream.destroy(); });
  stream.pipe(res);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    req.on('data', chunk => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        req.resume();
        finish(reject, Object.assign(new Error('payload too large'), { code: 'TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(resolve, Buffer.concat(chunks)));
    req.on('error', error => finish(reject, error));
    req.on('aborted', () => finish(reject, new Error('aborted')));
  });
}

function tokensMatch(provided) {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(token, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handleApi(req, res, pathname) {
  const expectedHost = `${HOST}:${port}`;
  const expectedOrigin = `http://${expectedHost}`;
  if (req.headers.host !== expectedHost) return sendJson(res, 403, { ok: false, error: 'forbidden_host' });
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== expectedOrigin) return sendJson(res, 403, { ok: false, error: 'forbidden_origin' });
  const provided = req.headers['x-pq-token'];
  if (typeof provided !== 'string' || provided.length === 0) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
  if (!tokensMatch(provided)) return sendJson(res, 403, { ok: false, error: 'forbidden_token' });

  if (pathname === '/api/health') {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    const disk = readDisk();
    const status = disk.status === 'ok' ? 'ok' : disk.status === 'missing' ? 'missing' : 'corrupt';
    const body = {
      ok: true,
      mode: 'local-file',
      dataFile,
      revision: typeof disk.revision === 'number' ? disk.revision : 0,
      status,
      updatedAt: disk.updatedAt ?? null,
    };
    if (disk.error) body.error = disk.error;
    return sendJson(res, 200, body);
  }

  if (pathname === '/api/state' || pathname === '/api/commit') {
    if (req.method === 'GET') {
      const disk = readDisk();
      if (disk.status === 'missing') return sendJson(res, 200, { ok: true, status: 'missing', revision: 0, data: null });
      if (disk.status === 'ok') {
        return sendJson(res, 200, { ok: true, status: 'ok', revision: disk.revision, updatedAt: disk.updatedAt, data: disk.data });
      }
      return sendJson(res, 422, { ok: false, status: disk.status, error: disk.error, dataFile });
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      if (!contentType.startsWith('application/json')) {
        return sendJson(res, 415, { ok: false, error: 'unsupported_media_type' });
      }
      const lengthHeader = req.headers['content-length'];
      if (lengthHeader !== undefined) {
        const declared = Number(lengthHeader);
        if (!Number.isFinite(declared) || declared < 0) return sendJson(res, 400, { ok: false, error: 'invalid_content_length' });
        if (declared > MAX_BODY) {
          res.setHeader('Connection', 'close');
          req.resume();
          return sendJson(res, 413, { ok: false, error: 'payload_too_large', limit: MAX_BODY });
        }
      }
      let buffer;
      try {
        buffer = await readBody(req, MAX_BODY);
      } catch (error) {
        if (error && error.code === 'TOO_LARGE') {
          res.setHeader('Connection', 'close');
          return sendJson(res, 413, { ok: false, error: 'payload_too_large', limit: MAX_BODY });
        }
        return sendJson(res, 400, { ok: false, error: 'invalid_body' });
      }
      let raw;
      try {
        raw = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      } catch {
        return sendJson(res, 400, { ok: false, error: 'invalid_utf8' });
      }
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return sendJson(res, 400, { ok: false, error: 'invalid_json' });
      }
      if (!isPlainObject(body)) return sendJson(res, 400, { ok: false, error: 'invalid_body' });
      if (!isValidExpectedRevision(body.expectedRevision)) {
        return sendJson(res, 400, { ok: false, error: 'invalid_expected_revision' });
      }
      if (!isPlainObject(body.data)) return sendJson(res, 400, { ok: false, error: 'invalid_data' });
      if (body.force !== undefined && typeof body.force !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'invalid_force' });
      }
      const outcome = await commitState({ expectedRevision: body.expectedRevision, data: body.data, force: body.force === true });
      return sendJson(res, outcome.status, outcome.body);
    }
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  }

  return sendJson(res, 404, { ok: false, error: 'not_found' });
}

let port = 0;

async function handle(req, res) {
  const pathname = sanitizePath(req.url ?? '/');
  if (pathname === null) return sendText(res, 403, 'Forbidden');
  const expectedHost = `${HOST}:${port}`;
  const host = req.headers.host;
  if (host !== expectedHost) {
    if (host === `localhost:${port}` && req.method === 'GET' && pathname === '/') {
      const suffix = typeof req.url === 'string' && req.url.startsWith('/') ? req.url : '/';
      return sendRedirect(res, `http://${expectedHost}${suffix}`);
    }
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      return sendJson(res, 403, { ok: false, error: 'forbidden_host' });
    }
    return sendText(res, 403, 'Forbidden');
  }
  if (pathname === '/api' || pathname.startsWith('/api/')) return handleApi(req, res, pathname);
  return handleStatic(req, res, pathname);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(error => {
    process.stderr.write(`[local-server] ${error && error.stack ? error.stack : error}\n`);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal_error' });
    else {
      try { res.end(); } catch { /* ignore */ }
    }
  });
});

function listenOn(candidatePort) {
  return new Promise((resolve, reject) => {
    const onError = error => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(candidatePort, HOST);
  });
}

function openBrowser(url) {
  try {
    const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Opening the browser is best-effort; the URL is already printed.
  }
}

async function start() {
  const lock = acquireServerLock();
  if (!lock.acquired) {
    const existing = lock.existing;
    const existingPort = Number.isInteger(existing?.port) && existing.port > 0 && existing.port <= 65535 ? existing.port : null;
    const existingToken = typeof existing?.token === 'string' && TOKEN_PATTERN.test(existing.token) ? existing.token : null;
    const existingUrl = existingPort && existingToken ? `http://${HOST}:${existingPort}/?pq_token=${existingToken}` : null;
    const ready = { url: existingUrl, port: existingPort, token: existingToken, dataFile };
    process.stdout.write(`PQ_SERVER_ALREADY_RUNNING ${JSON.stringify(ready)}\n`);
    if (options.open && existingUrl) openBrowser(existingUrl);
    return;
  }
  lockOwned = true;
  try {
    const preferred = options.port !== undefined
      ? options.port
      : (persistedSession?.port ?? DEFAULT_PORT);
    let actual;
    try {
      actual = await listenOn(preferred);
    } catch (error) {
      if (error && error.code === 'EADDRINUSE' && preferred !== 0) {
        process.stderr.write(`端口 ${preferred} 已被占用，自动改用可用端口。\n`);
        actual = await listenOn(0);
      } else {
        throw error;
      }
    }
    port = actual;
    writeFileAtomic0600(sessionFile, `${JSON.stringify({ token, port }, null, 2)}\n`);
    writeFileAtomic0600(lockFile, JSON.stringify({ pid: process.pid, port, token, startedAt: lock.startedAt }));
    serveReady();
  } catch (error) {
    releaseServerLock();
    throw error;
  }
}

function serveReady() {
  const url = `http://${HOST}:${port}/?pq_token=${token}`;
  process.stdout.write('Pocket Quiz 本地持久化服务已启动\n');
  process.stdout.write(`打开：${url}\n`);
  process.stdout.write(`数据文件：${dataFile}\n`);
  process.stdout.write('仅监听 127.0.0.1，按 Ctrl+C 停止。\n');
  if (!options.open) {
    process.stdout.write(`PQ_SERVER_READY ${JSON.stringify({ url, port, token, dataFile })}\n`);
  } else {
    openBrowser(url);
  }
}

function shutdown() {
  releaseServerLock();
  try {
    server.close(() => process.exit(0));
    server.closeIdleConnections?.();
    setTimeout(() => {
      server.closeAllConnections?.();
      process.exit(0);
    }, 300).unref();
  } catch {
    process.exit(0);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', releaseServerLock);

start().catch(error => {
  process.stderr.write(`无法启动本地持久化服务：${error && error.message ? error.message : error}\n`);
  process.exit(1);
});
