import { STORAGE_KEYS, MAX_ATTEMPT_LOG, createQuestionRecord, parseQuestionKey } from '../types';
import type { StatsMap, QuestionRecord, UserPrefs, AttemptLogEntry, SequentialCursors, Bank, PersistedSession,
  StorageBackupV2, BackupImportResult, RestoreMode, BankDependency, StorageHealth, MigrationState } from '../types';
import { applyAttempt } from '../domain/spaced-repetition';
import { allKeys, fields, localBackend, indexedBackend, openDatabase, legacyBanks, PayloadError, parseStored } from './backend';
import type { Backend, Change, Data, RawData, Key, StorageLike } from './backend';
import { object, preferences, validate, dependencies, importedBank } from './validation';
import { bankDependencies, namespaceImports, mergeContents, mergeLog } from './backup';
import type { Contents } from './backup';
import {
  LocalServerError, LocalServerStorageBackend, LOCAL_BOOTSTRAP_NOTICE, LOCAL_FILE_MESSAGES,
  browserSnapshot, detectLocalServerSession, hasBrowserProgress, probeLocalServer,
} from './local-server-backend';
import type { LocalServerSession } from './local-server-backend';

export type { StorageLike } from './backend';
export type BackupContents = Contents;
export interface StorageEnv {
  localStorage?: StorageLike | null;
  indexedDB?: IDBFactory | null;
  /** 显式指定本地硬盘服务会话（测试/预配置）；null 表示禁用自动探测 */
  localServer?: LocalServerSession | null;
  sessionStorage?: StorageLike | null;
  /** main.ts 同步从 URL 提取并移除的候选 pq_token（仅内存传递，验证成功前不落盘） */
  urlToken?: string | null;
}

export class StorageWriteError extends Error {
  constructor(readonly reason: 'quota_exceeded' | 'permission_denied' | 'transaction_aborted' | 'backend_unavailable'
    | 'version_conflict' | 'invalid_data', message: string, readonly plainMessage = false) {
    super(message);
    this.name = 'StorageWriteError';
  }
}

function writeError(error: unknown) {
  if (error instanceof StorageWriteError) return error;
  if (error instanceof LocalServerError) {
    const reason = error.reason === 'revision_conflict' ? 'version_conflict'
      : error.reason === 'unauthorized' ? 'permission_denied' : 'backend_unavailable';
    return new StorageWriteError(reason, error.message, true);
  }
  const name = object(error) ? error.name : '';
  const reason = name === 'QuotaExceededError' ? 'quota_exceeded' : name === 'SecurityError' || name === 'NotAllowedError'
    ? 'permission_denied' : name === 'AbortError' ? 'transaction_aborted' : name === 'VersionError' ? 'version_conflict'
    : error instanceof PayloadError || name === 'DataCloneError' ? 'invalid_data' : 'backend_unavailable';
  return new StorageWriteError(reason, `保存失败 (${reason})：${error}`);
}

function failureText(error: unknown) {
  if (error instanceof LocalServerError) return error.message;
  if (error instanceof StorageWriteError && error.plainMessage) return error.message;
  return String(error);
}

export interface CommittedAttempt extends AttemptLogEntry { attemptId: string; fingerprint?: string }
export interface AnswerCommit {
  attempt: CommittedAttempt;
  activeSession: PersistedSession | null;
  /** Only the cursors advanced by this answer, not an earlier snapshot of every scope. */
  sequentialCursors: SequentialCursors;
}
export interface ExamSettlement {
  attempts: CommittedAttempt[];
  activeSession?: PersistedSession | null;
}

export function isSafeKey(key: string) {
  return typeof key === 'string' && key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

export function migrateV1StatsRecord(raw: unknown): QuestionRecord {
  if (!object(raw)) return createQuestionRecord();
  const result = createQuestionRecord({ ...raw, inWrongBook: raw.inWrongBook === true,
    isFavorite: raw.isFavorite === true, manualMastered: raw.manualMastered === true,
    wrongReason: raw.wrongReason === 'manual' ? 'manual' : raw.wrongReason === 'auto' || raw.inWrongBook ? 'auto' : '',
    note: String(raw.note ?? ''), fingerprint: typeof raw.fingerprint === 'string' ? raw.fingerprint : undefined });
  for (const key of ['attempts', 'rightCount', 'wrongStreak', 'rightStreak', 'wbRightStreak', 'totalWrong',
    'graduatedCount', 'addedAt', 'lastPracticedAt', 'nextReviewAt', 'intervalDays', 'easeFactor', 'favoritedAt'] as const) {
    if (raw[key] === undefined) continue;
    const n = Number(raw[key]);
    result[key] = Number.isFinite(n) && n >= 0 && (key !== 'easeFactor' || n > 0) ? n : createQuestionRecord()[key];
  }
  return result;
}

function statsMap(raw: unknown): StatsMap {
  const stats: StatsMap = Object.create(null);
  if (object(raw)) for (const [key, value] of Object.entries(raw)) {
    if (isSafeKey(key)) stats[key] = migrateV1StatsRecord(value);
  }
  return stats;
}

function contents(raw: RawData): Contents {
  const cursors: SequentialCursors = Object.create(null);
  if (object(raw.sequentialCursors)) for (const [key, value] of Object.entries(raw.sequentialCursors)) {
    if (isSafeKey(key)) cursors[key] = value as number;
  }
  return { stats: statsMap(raw.stats), prefs: preferences(raw.prefs), sequentialCursors: cursors,
    activeSession: (raw.activeSession ?? null) as PersistedSession | null,
    attemptLog: (raw.attemptLog ?? []) as AttemptLogEntry[], extraBanks: (raw.extraBanks ?? []) as Bank[] };
}

function completed(): MigrationState {
  return { v1StatsMigrated: true, v1PrefsMigrated: true, v1ExtraBanksMigrated: true, completedAt: Date.now() };
}

interface ParsedBackup { data: Contents; required: BankDependency[] }

function parseBackup(raw: unknown): ParsedBackup | null {
  if (!object(raw) || !object(raw.stats)) return null;
  if (typeof raw.version === 'number' && raw.version > 2) throw new Error(`不支持的备份版本 v${raw.version}`);
  const v1 = raw.backupFormat === 'portable-quiz-backup-v1';
  if (v1 ? raw.version !== undefined && raw.version !== 1 : raw.backupFormat !== 'portable-quiz-backup-v2' || raw.version !== 2) return null;
  if (!v1 && (!object(raw.prefs) || !Array.isArray(raw.attemptLog) || !object(raw.sequentialCursors))) return null;
  if (raw.exportedAt !== undefined && (typeof raw.exportedAt !== 'string' || !Number.isFinite(Date.parse(raw.exportedAt)))) return null;
  if (raw.bankDependencies !== undefined && !dependencies(raw.bankDependencies)) return null;
  if (Object.keys(raw.stats).some(key => isSafeKey(key) && !parseQuestionKey(key))) return null;
  for (const key of fields) validate(key, raw[key]);
  const data = contents(raw);
  data.extraBanks = data.extraBanks.map(importedBank);
  data.attemptLog = mergeLog(data.attemptLog);
  // Session metadata is informational: replace never installs an external checkpoint.
  data.activeSession = null;
  return { data, required: (raw.bankDependencies ?? bankDependencies(data, [])) as BankDependency[] };
}

export class StorageAdapter {
  private backend!: Backend;
  private ls: StorageLike | null = null;
  private factory: IDBFactory | null = null;
  private localServer: LocalServerStorageBackend | null = null;
  private bootstrapped = false;
  private bootstrapNotice: string | null = null;
  private bootstrapWarning: string | null = null;
  private dirty = false;
  private opening?: Promise<void>;
  private queue = Promise.resolve();
  private subscribers = new Set<(health: Readonly<StorageHealth>) => void>();
  private state: StorageHealth;
  private external: BankDependency[] = [];
  private closed = false;

  constructor(private env: StorageEnv = {}) {
    const protocol = globalThis.location?.protocol.slice(0, -1);
    this.state = { backend: env.indexedDB ? 'indexeddb' : env.localStorage ? 'localstorage' : 'memory',
      protocol: protocol === 'http' || protocol === 'https' || protocol === 'file' ? protocol : 'other',
      status: 'degraded', lastSavedAt: 0, lastError: null, persisted: null, lastBackupAt: 0 };
  }

  get mode() { return this.state.backend; }
  get health(): Readonly<StorageHealth> { return this.state; }
  /** 本地硬盘模式是否刚完成首次浏览器进度播种 */
  get bootstrappedFromBrowser() { return this.bootstrapped; }
  /** 本地硬盘数据文件路径（仅 local-file 模式有值） */
  get localDataFile(): string | null { return this.localServer?.session.dataFile ?? null; }
  /** 消费一次性提示（由 AppState.init 负责 toast） */
  takeBootstrapNotice() {
    const notice = this.bootstrapNotice;
    this.bootstrapNotice = null;
    return notice;
  }
  takeBootstrapWarning() {
    const warning = this.bootstrapWarning;
    this.bootstrapWarning = null;
    return warning;
  }
  /** 降级期间是否有未能落盘的内存修改（决定重试后是否需要整份快照同步） */
  get hasUnsyncedWrites() { return this.dirty; }
  onHealthChange(listener: (health: Readonly<StorageHealth>) => void) {
    this.subscribers.add(listener);
    listener(this.state);
    return () => this.subscribers.delete(listener);
  }
  private update(patch: Partial<StorageHealth>) {
    this.state = { ...this.state, ...patch };
    for (const subscriber of this.subscribers) subscriber(this.state);
  }
  private report(error: unknown) {
    const corrupt = error instanceof PayloadError || this.state.status === 'corrupt';
    const localErrorReason = error instanceof LocalServerError ? error.reason
      : error instanceof PayloadError ? 'corrupt' : undefined;
    this.update({
      status: corrupt ? 'corrupt' : 'degraded',
      lastError: failureText(error),
      ...(localErrorReason ? { localErrorReason } : {}),
    });
  }
  setBankDependencies(banks: BankDependency[]) { this.external = banks; }

  ready() {
    return this.opening ??= this.open().catch(error => { this.report(error); throw error; });
  }

  private async open() {
    let issue: unknown;
    let hasSnapshot = false;
    try {
      this.ls = this.env.localStorage === undefined ? globalThis.localStorage ?? null : this.env.localStorage;
      hasSnapshot = this.ls?.getItem(STORAGE_KEYS.snapshot) != null;
    } catch (e) { this.ls = null; issue = e; }
    try { this.factory = this.env.indexedDB === undefined ? globalThis.indexedDB ?? null : this.env.indexedDB; }
    catch (e) { issue = e; }

    const detected = detectLocalServerSession({
      localServer: this.env.localServer,
      sessionStorage: this.env.sessionStorage,
      urlToken: this.env.urlToken,
    });
    if (detected) {
      const probe = await probeLocalServer(detected);
      let activeSession: LocalServerSession = detected;
      let activeProbe = probe;
      if (!probe.ok && detected.candidateToken && detected.storedToken
        && detected.storedToken !== detected.candidateToken) {
        const storedSession: LocalServerSession = {
          ...detected, token: detected.storedToken, candidateToken: undefined, storedToken: undefined,
        };
        activeSession = storedSession;
        activeProbe = await probeLocalServer(storedSession);
      }
      if (activeProbe.ok) {
        if (detected.candidateToken && activeSession.token === detected.candidateToken && detected.tokenKey) {
          try { detected.sessionStorage?.setItem(detected.tokenKey, detected.candidateToken); } catch { /* ignore */ }
        }
        const session = {
          ...activeSession, candidateToken: undefined, storedToken: undefined,
          dataFile: activeSession.dataFile ?? activeProbe.health.dataFile,
        };
        const backend = new LocalServerStorageBackend(session, activeProbe.health);
        if (activeProbe.health.status === 'missing') {
          const seeded = await this.seedFromBrowser(backend);
          if (seeded.seeded) {
            this.bootstrapped = true;
            this.bootstrapNotice = LOCAL_BOOTSTRAP_NOTICE;
          } else if (seeded.error) {
            this.bootstrapWarning = `无法将浏览器已有进度同步到本地硬盘：${seeded.error}`;
          }
        }
        this.backend = backend;
        this.localServer = backend;
        this.state.backend = 'local-file';
        const metadata = await this.backend.transaction(allKeys, false, raw => {
          for (const key of allKeys) validate(key, raw[key]);
          return { result: { lastSavedAt: Number(raw.lastSavedAt ?? 0), lastBackupAt: Number(raw.lastBackupAt ?? 0) } };
        });
        this.update({ ...metadata, persisted: null, status: 'persistent', lastError: null, localErrorReason: null });
        return;
      }
      // 不静默回退到浏览器存储，也不清除 sessionStorage 中已保存的 token（需用户显式重新打开）。
      const reason = activeProbe.auth ? 'unauthorized' : 'disconnected';
      const message = activeProbe.auth ? LOCAL_FILE_MESSAGES.unauthorized
        : activeProbe.error === LOCAL_FILE_MESSAGES.timeout ? LOCAL_FILE_MESSAGES.timeout
        : LOCAL_FILE_MESSAGES.disconnected;
      const session = { ...activeSession, candidateToken: undefined, storedToken: undefined };
      const backend = new LocalServerStorageBackend(session);
      this.backend = backend;
      this.localServer = backend;
      this.state.backend = 'local-file';
      this.update({ status: 'degraded', lastError: message, localErrorReason: reason, persisted: null });
      return;
    }

    let db: IDBDatabase | null = null;
    if (this.factory && !hasSnapshot) {
      try { db = await openDatabase(this.factory); }
      catch (error) {
        if (object(error) && error.name === 'VersionError') throw error;
        issue = error;
      }
    }
    if (db) {
      this.backend = indexedBackend(db);
      this.state.backend = 'indexeddb';
      // A prior local-only installation must remain visible if IndexedDB first becomes available.
      const present = await this.backend.transaction(allKeys, false, raw => ({ result: allKeys.some(k =>
        k === 'extraBanks' ? (raw.extraBanks as Bank[]).length > 0 : raw[k] !== undefined) }));
      if (!present && this.ls && fields.some(key => this.ls!.getItem(STORAGE_KEYS[key]) !== null)) {
        db.close();
        db = null;
      }
    }
    if (db) {
      const disconnected = () => {
        this.closed = true;
        this.report(new Error('IndexedDB 连接已关闭或版本已变化。请导出备份后刷新。'));
      };
      db.onversionchange = () => { db.close(); disconnected(); };
      db.onclose = disconnected;
    } else {
      this.backend = localBackend(this.ls);
      this.state.backend = this.ls ? 'localstorage' : 'memory';
      if (this.ls) {
        const probe = `pq-probe-${Math.random()}`;
        try { this.ls.setItem(probe, '1'); this.ls.removeItem(probe); }
        catch (error) { issue = writeError(error); }
      }
    }
    const metadata = await this.backend.transaction(allKeys, false, raw => {
      for (const key of allKeys) validate(key, raw[key]);
      return { result: { lastSavedAt: Number(raw.lastSavedAt ?? 0), lastBackupAt: Number(raw.lastBackupAt ?? 0) } };
    });
    let persisted: boolean | null = null;
    if (typeof globalThis.navigator?.storage?.persisted === 'function') {
      try { persisted = await navigator.storage.persisted(); }
      catch { persisted = null; } // StorageManager may not support opaque file origins.
    }
    this.update({ ...metadata, persisted, status: issue || this.mode === 'memory' ? 'degraded' : 'persistent',
      lastError: issue ? String(issue) : this.mode === 'memory' ? '仅内存，关闭页面后记录会丢失。' : null });
  }

  /**
   * 首次本地硬盘模式且 data/progress.json 缺失时，把浏览器存储里已有的 v2 进度播种到磁盘一次。
   * 读取失败或数据损坏不会阻止页面打开；磁盘已有 revision>0 时绝不用浏览器数据覆盖。
   */
  private async seedFromBrowser(backend: LocalServerStorageBackend): Promise<{ seeded: boolean; error?: string }> {
    let db: IDBDatabase | null = null;
    try {
      let source: Backend | null = null;
      if (this.ls && this.ls.getItem(STORAGE_KEYS.snapshot) !== null) {
        source = localBackend(this.ls);
      } else if (this.factory) {
        try { db = await openDatabase(this.factory); } catch { db = null; }
        if (db) {
          const candidate = indexedBackend(db);
          const present = await candidate.transaction(allKeys, false, raw => ({ result: allKeys.some(key =>
            key === 'extraBanks' ? ((raw.extraBanks as Bank[] | undefined)?.length ?? 0) > 0 : raw[key] !== undefined) }));
          if (present) source = candidate;
        }
        if (!source && this.ls && fields.some(key => this.ls!.getItem(STORAGE_KEYS[key]) !== null)) {
          source = localBackend(this.ls);
        }
      } else if (this.ls) {
        source = localBackend(this.ls);
      }
      if (!source) return { seeded: false };
      const raw = await source.transaction(allKeys, false, current => {
        for (const key of allKeys) validate(key, current[key]);
        return { result: { ...current } as RawData };
      });
      if (!hasBrowserProgress(raw)) return { seeded: false };
      await backend.seed(browserSnapshot(raw));
      return { seeded: true };
    } catch (error) {
      return { seeded: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  private run<T>(keys: Key[], write: boolean, change: (raw: RawData) => Change<T>): Promise<T> {
    const operation = this.queue.then(async () => {
      try {
        await this.ready();
        if (this.closed) throw new Error('存储连接已关闭，请刷新页面。');
        if (write && this.state.status === 'corrupt') throw new PayloadError('CORRUPT', '只读');
        let savedAt = 0;
        const value = await this.backend.transaction(keys, write, raw => {
          for (const key of keys) validate(key, raw[key]);
          const changes = change(raw);
          if (changes.set || changes.putBanks) {
            const set = changes.set ??= {};
            if (!set.lastBackupAt && this.mode !== 'memory') set.lastSavedAt = savedAt = Date.now();
          }
          return changes;
        });
        if (savedAt && !this.closed) {
          this.update({ lastSavedAt: savedAt, status: 'persistent', lastError: null, localErrorReason: null });
        }
        return value;
      } catch (error) {
        const corrupt = error instanceof PayloadError || this.state.status === 'corrupt';
        const failure = write ? writeError(error) : error;
        if (write) this.dirty = true;
        const localErrorReason = error instanceof LocalServerError ? error.reason
          : error instanceof PayloadError ? 'corrupt' : undefined;
        this.update({
          status: corrupt ? 'corrupt' : 'degraded',
          lastError: failureText(failure),
          ...(localErrorReason ? { localErrorReason } : {}),
        });
        throw failure;
      }
    });
    // Only the mutex tail recovers; the caller always receives the original rejection.
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  /** 本地硬盘模式降级后的「重试连接」：仅当磁盘 revision 未变化时才允许继续写入。 */
  retryLocalServer(): Promise<{ ok: boolean; reason?: string; health: Readonly<StorageHealth> }> {
    const operation = this.queue.then(async () => {
      const backend = this.localServer;
      if (!backend) return { ok: false, reason: 'not-local-file', health: this.health };
      const result = await backend.checkRecovery();
      if (result.ok) {
        this.update({ status: 'persistent', lastError: null, localErrorReason: null });
        return { ok: true, health: this.health };
      }
      if (result.reason === 'corrupt') {
        this.update({
          status: 'corrupt', lastError: String(result.error ?? LOCAL_FILE_MESSAGES.corrupt), localErrorReason: 'corrupt',
        });
        return { ok: false, reason: 'corrupt', health: this.health };
      }
      const message = result.reason === 'conflict' ? LOCAL_FILE_MESSAGES.conflict
        : result.reason === 'unauthorized' ? LOCAL_FILE_MESSAGES.unauthorized
        : LOCAL_FILE_MESSAGES.disconnected;
      const localErrorReason: StorageHealth['localErrorReason'] = result.reason === 'conflict' ? 'revision_conflict'
        : result.reason === 'unauthorized' ? 'unauthorized' : 'disconnected';
      this.update({ status: 'degraded', lastError: message, localErrorReason });
      return { ok: false, reason: result.reason, health: this.health };
    });
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  /** 重试连接成功后，把当前内存中的完整进度写回本地硬盘（断线期间未能落盘的修改）。 */
  syncSnapshot(contents: Contents) {
    for (const key of ['stats', 'prefs', 'attemptLog', 'activeSession', 'sequentialCursors', 'extraBanks'] as const) {
      validate(key, contents[key]);
    }
    return this.run([...fields, 'receipts'], true, raw => {
      const receipts = new Set<string>(Array.isArray(raw.receipts) ? raw.receipts as string[] : []);
      for (const entry of contents.attemptLog) if (entry.attemptId) receipts.add(entry.attemptId);
      const set: Partial<Data> = { ...contents, receipts: [...receipts] };
      validate('receipts', set.receipts);
      return { result: undefined, set };
    }).then(value => {
      this.dirty = false;
      return value;
    });
  }

  async exportRaw() {
    if (!this.backend) throw new Error('存档不可读取');
    return { backend: this.mode, data: await this.backend.dump(), v1Stats: this.ls?.getItem(STORAGE_KEYS.v1Stats),
      v1Prefs: this.ls?.getItem(STORAGE_KEYS.v1Prefs) };
  }
  loadData() { return this.run(fields, false, raw => ({ result: contents(raw) })); }
  private read<K extends keyof Contents>(key: K) {
    return this.run([key], false, raw => ({ result: contents({ [key]: raw[key] })[key] }));
  }
  private save(set: Partial<Data>) {
    return this.run(Object.keys(set) as Key[], true, () => {
      for (const key of Object.keys(set) as Key[]) validate(key, set[key]);
      return { result: undefined, set };
    });
  }
  loadStats() { return this.read('stats'); }
  saveStats(stats: StatsMap) { return this.save({ stats: statsMap(stats) }); }
  loadPrefs() { return this.read('prefs'); }
  savePrefs(prefs: UserPrefs) { return this.save({ prefs: { ...prefs } }); }
  loadAttemptLog() { return this.read('attemptLog'); }
  saveAttemptLog(log: AttemptLogEntry[]) { return this.save({ attemptLog: log.slice(-MAX_ATTEMPT_LOG) }); }
  appendAttemptLog(entry: AttemptLogEntry) {
    return this.run(['attemptLog'], true, raw => {
      validate('attemptLog', [entry]);
      const log = (raw.attemptLog ?? []) as AttemptLogEntry[];
      if (entry.attemptId && log.some(e => e.attemptId === entry.attemptId)) return { result: log };
      log.push(entry);
      if (log.length > MAX_ATTEMPT_LOG) log.splice(0, log.length - MAX_ATTEMPT_LOG);
      return { result: log, set: { attemptLog: log } };
    });
  }
  loadActiveSession() { return this.read('activeSession'); }
  saveActiveSession(session: PersistedSession | null) { return this.save({ activeSession: session }); }
  loadSequentialCursors() { return this.read('sequentialCursors'); }
  saveSequentialCursors(cursors: SequentialCursors) { return this.save({ sequentialCursors: { ...cursors } }); }
  loadExtraBanks() { return this.read('extraBanks'); }
  saveExtraBank(bank: Bank) { return this.saveExtraBanks([bank]); }
  saveExtraBanks(banks: Bank[], prefs?: UserPrefs) {
    return this.run([], true, () => {
      validate('extraBanks', banks);
      if (prefs) validate('prefs', prefs);
      return { result: undefined, putBanks: banks, set: prefs ? { prefs } : undefined };
    });
  }
  clearExtraBanks() { return this.save({ extraBanks: [] }); }
  resetProgress() {
    return this.save({ stats: {}, attemptLog: [], receipts: [], sequentialCursors: {}, activeSession: null, migration: completed() });
  }

  commitAnswer({ attempt, activeSession, sequentialCursors }: AnswerCommit) {
    return this.settle([attempt], activeSession, sequentialCursors);
  }
  commitExamSettlement({ attempts, activeSession = null }: ExamSettlement) {
    return this.settle(attempts, activeSession, {});
  }
  private settle(attempts: CommittedAttempt[], activeSession: PersistedSession | null, cursors: SequentialCursors) {
    return this.run(['stats', 'attemptLog', 'sequentialCursors', 'activeSession', 'receipts'], true, raw => {
      validate('attemptLog', attempts);
      validate('activeSession', activeSession);
      validate('sequentialCursors', cursors);
      const { stats, attemptLog, sequentialCursors } = contents(raw);
      const receipts = new Set((raw.receipts ?? []) as string[]);
      for (const e of attemptLog) if (e.attemptId) receipts.add(e.attemptId);
      let applied = 0;
      for (const { attemptId, fingerprint, ...e } of attempts) {
        if (!attemptId) throw new StorageWriteError('invalid_data', '缺少作答编号');
        // A retry replays its checkpoint without incrementing the same attempt again.
        if (receipts.has(attemptId)) continue;
        receipts.add(attemptId);
        const { record } = applyAttempt(stats[e.key] ?? createQuestionRecord(), e.outcome, e.ts);
        if (fingerprint) record.fingerprint = fingerprint;
        stats[e.key] = record;
        attemptLog.push(e);
        applied++;
      }
      for (const [key, value] of Object.entries(cursors)) sequentialCursors[key] = Math.max(value, sequentialCursors[key] ?? 0);
      if (attemptLog.length > MAX_ATTEMPT_LOG) attemptLog.splice(0, attemptLog.length - MAX_ATTEMPT_LOG);
      const retained = [...receipts].slice(-Math.max(10000, MAX_ATTEMPT_LOG * 2));
      return { result: applied, set: { stats, attemptLog, activeSession, sequentialCursors, receipts: retained } };
    });
  }

  async exportBackup(live?: Contents): Promise<StorageBackupV2> {
    const data = live ?? await this.loadData();
    const now = Date.now();
    this.update({ lastBackupAt: now });
    return { backupFormat: 'portable-quiz-backup-v2', version: 2, exportedAt: new Date(now).toISOString(),
      ...data, bankDependencies: bankDependencies(data, this.external) };
  }
  recordBackup() { return this.save({ lastBackupAt: this.health.lastBackupAt }); }

  async importBackup(raw: unknown, { mode = 'replace' }: { mode?: RestoreMode } = {}): Promise<BackupImportResult> {
    let parsed: ParsedBackup | null;
    try { parsed = parseBackup(raw); }
    catch (error) {
      return { ...contents({}), ok: false, error: `备份校验失败：${error}`, restoredStats: 0, restoredAttempts: 0, missingBankDependencies: [] };
    }
    if (!parsed || (mode !== 'replace' && mode !== 'merge')) {
      return { ...contents({}), ok: false, error: '不是有效的学习备份文件', restoredStats: 0, restoredAttempts: 0, missingBankDependencies: [] };
    }
    const { data, required } = parsed;
    return this.run([...fields, 'receipts'], true, current => {
      const local = contents(current);
      const reserved = new Set(this.external.map(d => d.bankId));
      if (mode === 'merge') for (const bank of local.extraBanks) reserved.add(bank.bankId);
      const conflict = data.extraBanks.find(bank => !bank.bankId.startsWith('import:') && reserved.has(bank.bankId));
      if (conflict) throw new StorageWriteError('version_conflict', `备份题库 ${conflict.bankId} 与现有题库 ID 冲突，请先重命名或导出新版备份。`);
      if (mode === 'replace') {
        namespaceImports(data, this.external);
      } else {
        namespaceImports(data, this.external, local.extraBanks.map(b => b.bankId));
      }
      const next = mode === 'merge' ? mergeContents(local, data) : data;
      const available = new Map([...this.external, ...next.extraBanks].map(b => [b.bankId, b.bankVersion]));
      const missingBankDependencies = required.filter(d => !available.has(d.bankId)
        || (d.bankVersion && available.get(d.bankId) !== d.bankVersion));
      const receipts = new Set<string>(mode === 'merge' ? current.receipts as string[] | undefined : undefined);
      for (const e of next.attemptLog) if (e.attemptId) receipts.add(e.attemptId);
      return { set: { ...next, migration: completed(), receipts: [...receipts] }, result: { ...next, ok: true,
        restoredStats: Object.keys(data.stats).length, restoredAttempts: data.attemptLog.length, missingBankDependencies } };
    });
  }

  async migrateV1ToV2() {
    const done = await this.run(['migration'], false, raw => ({ result: !!raw.migration }));
    if (done) return false;
    let oldStats: unknown, oldPrefs: unknown, oldBanks: Bank[];
    try {
      oldStats = parseStored(STORAGE_KEYS.v1Stats, this.ls?.getItem(STORAGE_KEYS.v1Stats));
      oldPrefs = parseStored(STORAGE_KEYS.v1Prefs, this.ls?.getItem(STORAGE_KEYS.v1Prefs));
      validate('stats', oldStats);
      if (oldPrefs !== undefined && !object(oldPrefs)) throw new PayloadError('CORRUPT', STORAGE_KEYS.v1Prefs);
      oldBanks = this.factory && (this.mode === 'indexeddb' || this.mode === 'local-file')
        ? (await legacyBanks(this.factory)).map(importedBank) : [];
    } catch (error) { this.report(error); throw error; }
    return this.run([...fields, 'migration'], true, raw => {
      if (raw.migration) return { result: false };
      const data = contents(raw);
      const stats = raw.stats === undefined && oldStats !== undefined;
      const prefs = raw.prefs === undefined && oldPrefs !== undefined;
      if (stats) data.stats = statsMap(oldStats);
      if (prefs) data.prefs = preferences(oldPrefs, true);
      const banks = new Map(data.extraBanks.map(b => [b.bankId, b]));
      const size = banks.size;
      for (const bank of oldBanks) if (!banks.has(bank.bankId)) banks.set(bank.bankId, bank);
      data.extraBanks = [...banks.values()];
      const rename = namespaceImports(data, this.external);
      const changed = stats || prefs || banks.size !== size || rename;
      return { result: changed, set: { ...(changed ? data : {}), migration: completed() } };
    });
  }
}

export function createStorageAdapter(env?: StorageEnv) {
  return new StorageAdapter(env);
}
