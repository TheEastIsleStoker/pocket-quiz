import { DEFAULT_USER_PREFS } from '../types';
import type { Bank, LocalFileHealth } from '../types';
import { allKeys, PayloadError } from './backend';
import type { Backend, Change, Key, RawData, StorageLike } from './backend';

/** 首次将浏览器既有进度自动同步到 data/progress.json 后的提示（AppState.init 负责 toast） */
export const LOCAL_BOOTSTRAP_NOTICE = '✓ 已将浏览器已有进度自动同步到本地硬盘 data/progress.json';
export const LOCAL_TOKEN_KEY_PREFIX = 'pq_local_token:';

/** 本地硬盘模式下的用户可见错误文案（横幅与 health.lastError 共用） */
export const LOCAL_FILE_MESSAGES = {
  disconnected: '本地硬盘持久化服务已断开，当前修改仅暂存在内存中。请重新启动「开始刷题」或立即导出备份。',
  timeout: '本地硬盘持久化服务响应超时，当前修改仅暂存在内存中。请重新启动「开始刷题」或立即导出备份。',
  conflict: '本地进度文件已在其他页面或程序中更新，当前页面数据已过期。请刷新页面加载最新进度（刷新前可先导出备份）。',
  corrupt: '本地进度文件 data/progress.json 已损坏或版本不受支持，已停止写入以保护原文件，请导出备份或修复后重试。',
  unauthorized: '本地服务授权已失效，请通过「开始刷题」重新打开页面。',
  server: '本地硬盘服务请求失败，请重试或导出备份。',
} as const;

export const LOCAL_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const REQUEST_TIMEOUT_MS = 8000;

export type LocalServerErrorReason = 'disconnected' | 'revision_conflict' | 'unauthorized' | 'server_error';

export class LocalServerError extends Error {
  constructor(readonly reason: LocalServerErrorReason, message: string) {
    super(message);
    this.name = 'LocalServerError';
  }
}

/** 与浏览器/Node fetch 兼容的最小接口（避免 DOM 与 Node 类型声明冲突） */
export interface FetchResponseLike {
  status: number;
  json(): Promise<unknown>;
}
export type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<FetchResponseLike>;

export interface LocalServerConfig {
  baseUrl: string;
  token: string;
  fetchImpl?: FetchLike;
  requestTimeoutMs?: number;
  /** 仅用于展示/导出；真实路径以服务端 /api/health 返回的 dataFile 为准 */
  dataFile?: string;
}

export interface LocalServerSession extends LocalServerConfig {
  tokenKey?: string;
  sessionStorage?: StorageLike | null;
  /** URL 中携带、尚未验证的候选 token（验证成功前不写入 sessionStorage） */
  candidateToken?: string;
  /** sessionStorage 中已有的 token（候选 token 验证失败时继续使用） */
  storedToken?: string | null;
}

type JsonObject = Record<string, unknown>;

interface DiskState {
  status: 'missing' | 'ok';
  revision: number;
  updatedAt: string | number | null;
  data: JsonObject;
}

export type LocalServerRecovery =
  | { ok: true; revision: number }
  | { ok: false; reason: 'conflict' | 'disconnected' | 'corrupt' | 'unauthorized'; error?: Error };

export type LocalServerProbeResult =
  | { ok: true; health: LocalFileHealth; session: LocalServerSession }
  | { ok: false; auth: boolean; error: string };

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readSessionStorage(preferred?: StorageLike | null): StorageLike | null {
  if (preferred !== undefined) return preferred;
  try {
    return typeof globalThis.sessionStorage !== 'undefined' ? globalThis.sessionStorage : null;
  } catch {
    return null;
  }
}

export function clearLocalServerToken(session: Pick<LocalServerSession, 'tokenKey' | 'sessionStorage'> | null | undefined) {
  if (!session?.tokenKey) return;
  try { session.sessionStorage?.removeItem(session.tokenKey); } catch { /* storage may be unavailable */ }
}

/**
 * 同步从地址栏提取并移除 pq_token，返回合法的候选 token（64 位小写 hex）。
 * 非法格式的 token 会被移除并忽略，不触碰已保存的会话。
 */
export function takeUrlLocalToken(): string | null {
  const loc = typeof globalThis.location !== 'undefined' ? globalThis.location : undefined;
  if (!loc || typeof loc.search !== 'string' || !loc.search) return null;
  let raw = '';
  try {
    const params = new URLSearchParams(loc.search);
    if (!params.has('pq_token')) return null;
    raw = params.get('pq_token')?.trim() ?? '';
    params.delete('pq_token');
    const query = params.toString();
    globalThis.history?.replaceState(null, '', `${loc.pathname}${query ? `?${query}` : ''}${loc.hash}`);
  } catch {
    return LOCAL_TOKEN_PATTERN.test(raw) ? raw : null;
  }
  return LOCAL_TOKEN_PATTERN.test(raw) ? raw : null;
}

/**
 * 仅在 127.0.0.1 且携带 pq_token（URL 或 sessionStorage）时启用本地硬盘后端。
 * URL 中的 pq_token 只作为候选 token 返回，验证成功后才写入 sessionStorage；
 * 刷新后仍可继续使用已保存的 token。file:// 与 GitHub Pages（非 127.0.0.1）环境永远返回 null。
 */
export function detectLocalServerSession(
  env: { localServer?: LocalServerConfig | null; sessionStorage?: StorageLike | null; urlToken?: string | null } = {},
): LocalServerSession | null {
  if (env.localServer === null) return null;
  if (env.localServer) return { ...env.localServer, sessionStorage: readSessionStorage(env.sessionStorage) };
  const loc = typeof globalThis.location !== 'undefined' ? globalThis.location : undefined;
  if (!loc || loc.hostname !== '127.0.0.1' || loc.protocol !== 'http:') return null;
  const sessionStorage = readSessionStorage(env.sessionStorage);
  const tokenKey = `${LOCAL_TOKEN_KEY_PREFIX}${loc.host}`;
  let stored: string | null = null;
  try { stored = sessionStorage?.getItem(tokenKey) ?? null; } catch { stored = null; }
  const candidate = env.urlToken === undefined
    ? takeUrlLocalToken()
    : (typeof env.urlToken === 'string' && LOCAL_TOKEN_PATTERN.test(env.urlToken) ? env.urlToken : null);
  if (candidate) {
    return { baseUrl: loc.origin, token: candidate, tokenKey, sessionStorage, candidateToken: candidate, storedToken: stored };
  }
  if (!stored) return null;
  return { baseUrl: loc.origin, token: stored, tokenKey, sessionStorage };
}

async function requestJson(
  session: LocalServerConfig, method: 'GET' | 'PUT' | 'POST', pathname: string, body?: unknown,
): Promise<{ status: number; body: JsonObject | null }> {
  const fetchImpl = session.fetchImpl
    ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch as unknown as FetchLike : null);
  if (!fetchImpl) throw new LocalServerError('disconnected', LOCAL_FILE_MESSAGES.disconnected);
  const headers: Record<string, string> = { 'X-PQ-Token': session.token };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const timeoutMs = typeof session.requestTimeoutMs === 'number' && session.requestTimeoutMs > 0
    ? session.requestTimeoutMs : REQUEST_TIMEOUT_MS;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller?.abort();
        reject(new LocalServerError('disconnected', LOCAL_FILE_MESSAGES.timeout));
      }, timeoutMs);
    });
    const requestPromise = (async () => {
      const response = await fetchImpl(`${session.baseUrl.replace(/\/+$/, '')}${pathname}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller?.signal,
      });
      let payload: unknown = null;
      try { payload = await response.json(); } catch { payload = null; }
      return { response, payload };
    })();
    const { response, payload } = await Promise.race([requestPromise, timeoutPromise]);
    return { status: response.status, body: isPlainObject(payload) ? payload : null };
  } catch (error) {
    if (error instanceof LocalServerError) throw error;
    if (controller?.signal.aborted || (isPlainObject(error) && error.name === 'AbortError')
      || (error instanceof Error && error.name === 'AbortError')) {
      throw new LocalServerError('disconnected', LOCAL_FILE_MESSAGES.timeout);
    }
    throw new LocalServerError('disconnected', LOCAL_FILE_MESSAGES.disconnected);
  } finally {
    clearTimeout(timer);
  }
}

function failure(status: number, body: JsonObject | null): Error {
  if (status === 409) return new LocalServerError('revision_conflict', LOCAL_FILE_MESSAGES.conflict);
  if (status === 422) {
    return body?.status === 'unsupported_version'
      ? new PayloadError('UNSUPPORTED_VERSION', 'data/progress.json')
      : new PayloadError('CORRUPT', 'data/progress.json');
  }
  if (status === 401 || status === 403) return new LocalServerError('unauthorized', LOCAL_FILE_MESSAGES.unauthorized);
  if (status === 413) {
    return new LocalServerError('server_error', '本地进度超过 25 MB 上限，无法保存。请导出备份后清理或重置记录。');
  }
  const detail = typeof body?.error === 'string' ? body.error : `HTTP ${status}`;
  return new LocalServerError('server_error', `本地硬盘服务请求失败（${detail}），请重试或导出备份。`);
}

export async function probeLocalServer(session: LocalServerSession): Promise<LocalServerProbeResult> {
  try {
    const { status, body } = await requestJson(session, 'GET', '/api/health');
    if (status === 401 || status === 403) {
      return { ok: false, auth: true, error: `本地服务认证失败 (HTTP ${status})` };
    }
    if (status !== 200 || !body || body.ok !== true || body.mode !== 'local-file'
      || typeof body.dataFile !== 'string' || typeof body.status !== 'string'
      || typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision) || body.revision < 0) {
      return { ok: false, auth: false, error: `本地服务健康检查失败 (HTTP ${status})` };
    }
    const health: LocalFileHealth = {
      ok: true,
      mode: 'local-file',
      dataFile: body.dataFile,
      revision: body.revision,
      status: body.status === 'ok' ? 'ok' : body.status === 'missing' ? 'missing' : 'corrupt',
      updatedAt: typeof body.updatedAt === 'string' || typeof body.updatedAt === 'number' ? body.updatedAt : null,
      ...(typeof body.error === 'string' ? { error: body.error } : {}),
    };
    return { ok: true, health, session };
  } catch (error) {
    return { ok: false, auth: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 将任意浏览器后端读出的 RawData 补齐为完整 LocalFileSnapshot（migration 缺失时不写 null）。 */
export function browserSnapshot(raw: RawData): JsonObject {
  const out: JsonObject = {
    stats: raw.stats ?? {},
    prefs: raw.prefs ?? { ...DEFAULT_USER_PREFS },
    attemptLog: raw.attemptLog ?? [],
    activeSession: raw.activeSession ?? null,
    sequentialCursors: raw.sequentialCursors ?? {},
    extraBanks: raw.extraBanks ?? [],
    receipts: raw.receipts ?? [],
    lastSavedAt: typeof raw.lastSavedAt === 'number' ? raw.lastSavedAt : 0,
    lastBackupAt: typeof raw.lastBackupAt === 'number' ? raw.lastBackupAt : 0,
  };
  if (raw.migration !== undefined && raw.migration !== null) out.migration = raw.migration;
  return out;
}

/** 浏览器存储里是否已有可迁移的实质学习进度（默认偏好设置不算）。 */
export function hasBrowserProgress(raw: RawData): boolean {
  const stats = isPlainObject(raw.stats) && Object.keys(raw.stats).length > 0;
  const banks = Array.isArray(raw.extraBanks) && raw.extraBanks.length > 0;
  const log = Array.isArray(raw.attemptLog) && raw.attemptLog.length > 0;
  const cursors = isPlainObject(raw.sequentialCursors) && Object.keys(raw.sequentialCursors).length > 0;
  return stats || banks || log || cursors;
}

/**
 * data/progress.json 的本地硬盘后端。
 * 事务不变量：revision 对应本页最近一次读取/写入的磁盘版本。
 * 任何写事务若发现磁盘 revision 已变化（其它页面/程序更新），立即进入 diverged 状态并抛出冲突，
 * 绝不用过期内存覆盖更新的磁盘数据；直到刷新页面才重新同步。
 */
export class LocalServerStorageBackend implements Backend {
  revision = 0;
  diverged = false;
  private synced: boolean;

  constructor(readonly session: LocalServerSession, health?: LocalFileHealth) {
    this.synced = Boolean(health && Number.isSafeInteger(health.revision) && health.revision >= 0);
    if (this.synced && health) this.revision = health.revision;
  }

  private async fetchDisk(): Promise<DiskState> {
    const { status, body } = await requestJson(this.session, 'GET', '/api/state');
    if (status !== 200 || !body || body.ok !== true) throw failure(status, body);
    if (body.status === 'missing') return { status: 'missing', revision: 0, updatedAt: null, data: {} };
    if (body.status !== 'ok' || typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision)
      || body.revision < 0 || !isPlainObject(body.data)) {
      throw new PayloadError('CORRUPT', 'data/progress.json');
    }
    const updatedAt = typeof body.updatedAt === 'string' || typeof body.updatedAt === 'number' ? body.updatedAt : null;
    return { status: 'ok', revision: body.revision, updatedAt, data: body.data };
  }

  async transaction<T>(keys: Key[], write: boolean, change: (raw: RawData) => Change<T>): Promise<T> {
    if (write && this.diverged) throw new LocalServerError('revision_conflict', LOCAL_FILE_MESSAGES.conflict);
    const disk = await this.fetchDisk();
    if (!this.synced) {
      this.synced = true;
      if (disk.status === 'ok') this.revision = disk.revision;
    } else {
      if (disk.status === 'missing' && this.revision > 0) {
        this.diverged = true;
        throw new LocalServerError('revision_conflict', LOCAL_FILE_MESSAGES.conflict);
      }
      if (disk.status === 'ok' && disk.revision < this.revision) {
        this.diverged = true;
        throw new LocalServerError('revision_conflict', LOCAL_FILE_MESSAGES.conflict);
      }
    }
    if (write && disk.revision !== this.revision) {
      this.diverged = true;
      throw new LocalServerError('revision_conflict', LOCAL_FILE_MESSAGES.conflict);
    }
    const raw: RawData = disk.status === 'ok' ? { ...disk.data } as RawData : {};
    const update = change(raw);
    if (!write) {
      if (disk.status === 'ok') this.revision = disk.revision;
      return update.result;
    }
    if (!update.set && !update.putBanks) return update.result;

    const next = browserSnapshot(disk.data as RawData);
    if (update.set) {
      for (const key of allKeys) {
        const value = update.set[key];
        if (value !== undefined) next[key] = value;
      }
    }
    if (update.putBanks) {
      const banks = new Map(((next.extraBanks ?? []) as Bank[]).map(bank => [bank.bankId, bank]));
      for (const bank of update.putBanks) banks.set(bank.bankId, bank);
      next.extraBanks = [...banks.values()];
    }
    const { status, body } = await requestJson(this.session, 'PUT', '/api/state', {
      expectedRevision: this.revision, data: next,
    });
    if (status !== 200 || !body || body.ok !== true) {
      if (status === 409) this.diverged = true;
      throw failure(status, body);
    }
    if (typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision) || body.revision < 0) {
      throw new LocalServerError('server_error', LOCAL_FILE_MESSAGES.server);
    }
    this.revision = body.revision;
    this.synced = true;
    return update.result;
  }

  /** 首次启动且磁盘缺失时，用浏览器既有进度播种 data/progress.json（expectedRevision 0）。 */
  async seed(data: JsonObject): Promise<void> {
    const { status, body } = await requestJson(this.session, 'PUT', '/api/state', { expectedRevision: 0, data });
    if (status !== 200 || !body || body.ok !== true) throw failure(status, body);
    if (typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision) || body.revision < 0) {
      throw new LocalServerError('server_error', LOCAL_FILE_MESSAGES.server);
    }
    this.revision = body.revision;
    this.synced = true;
    this.diverged = false;
  }

  /** 断线/降级后重试：只有磁盘 revision 与本页已知 revision 一致时才能安全续写。 */
  async checkRecovery(): Promise<LocalServerRecovery> {
    if (this.diverged) return { ok: false, reason: 'conflict' };
    const known = this.revision;
    let disk: DiskState;
    try {
      disk = await this.fetchDisk();
    } catch (error) {
      if (error instanceof PayloadError) return { ok: false, reason: 'corrupt', error };
      if (error instanceof LocalServerError) {
        if (error.reason === 'revision_conflict') {
          this.diverged = true;
          return { ok: false, reason: 'conflict', error };
        }
        if (error.reason === 'unauthorized') return { ok: false, reason: 'unauthorized', error };
        return { ok: false, reason: 'disconnected', error };
      }
      return { ok: false, reason: 'disconnected', error: new LocalServerError('disconnected', LOCAL_FILE_MESSAGES.disconnected) };
    }
    if (!this.synced) {
      if (disk.revision > 0) {
        // 本页启动时从未加载过磁盘数据；若磁盘已有记录，绝不能放行内存快照覆盖，必须刷新读取最新进度。
        this.diverged = true;
        return { ok: false, reason: 'conflict', error: new LocalServerError('revision_conflict', LOCAL_FILE_MESSAGES.conflict) };
      }
      this.synced = true;
      this.revision = 0;
      return { ok: true, revision: 0 };
    }
    if (disk.revision !== known) {
      this.diverged = true;
      return { ok: false, reason: 'conflict', error: new LocalServerError('revision_conflict', LOCAL_FILE_MESSAGES.conflict) };
    }
    this.revision = disk.revision;
    return { ok: true, revision: disk.revision };
  }

  async dump(): Promise<unknown> {
    const dataFile = this.session.dataFile ?? 'data/progress.json';
    try {
      const disk = await this.fetchDisk();
      return {
        backend: 'local-file', dataFile, status: disk.status, revision: disk.revision,
        updatedAt: disk.updatedAt, data: disk.status === 'ok' ? disk.data : null,
      };
    } catch (error) {
      if (error instanceof PayloadError) {
        return {
          backend: 'local-file', dataFile,
          status: error.reason === 'UNSUPPORTED_VERSION' ? 'unsupported_version' : 'corrupt',
          error: String(error),
        };
      }
      throw error;
    }
  }
}
