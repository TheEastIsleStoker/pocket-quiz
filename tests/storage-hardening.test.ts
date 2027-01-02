import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import katex from 'katex';
import 'katex/contrib/mhchem';
import { renderMathToHtml } from '../src/renderer/math-engine';
import { preferences } from '../src/storage/validation';
import { ALL_SUBJECTS, AppState } from '../src/ui/state';
import { createStorageAdapter, StorageWriteError } from '../src/storage/storage-adapter';
import type { StorageLike } from '../src/storage/storage-adapter';
import { STORAGE_KEYS, DEFAULT_USER_PREFS, createQuestionRecord, makeQuestionKey } from '../src/types';
import type { AttemptLogEntry, Bank, PersistedSession, SessionConfig } from '../src/types';

class FakeLocalStorage implements StorageLike {
  readonly map = new Map<string, string>();
  failWrites = false;
  failKey: string | null = null;
  getItem(key: string) {
    if (key === this.failKey) throw new DOMException('blocked', 'SecurityError');
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string) {
    if (this.failWrites) throw new DOMException('full', 'QuotaExceededError');
    this.map.set(key, String(value));
  }
  removeItem(key: string) { this.map.delete(key); }
}

function config(): SessionConfig {
  return { mode: 'random', bankIds: ['bank'], selectedScopedCats: ['all'], originTypes: ['all'], tags: [],
    tier: 10, smartWeight: true, shuffleOptions: false, proofMode: 'no_proof', skipMastered: false, onlyUnseen: false };
}
function session(id = 's1'): PersistedSession {
  return { version: 2, id, title: '测试', mode: 'random', config: config(), items: [], currentIndex: 0,
    createdAt: 1, updatedAt: 2, flaggedKeys: [], finished: false };
}
function entry(index: number, overrides: Partial<AttemptLogEntry> = {}): AttemptLogEntry {
  return { ts: 1000 + index, key: 'bank::q1', bankId: 'bank', category: 'c', tags: [], outcome: 'right', ...overrides };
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
function backup(overrides: Record<string, unknown> = {}) {
  return {
    backupFormat: 'portable-quiz-backup-v2', version: 2, exportedAt: new Date().toISOString(),
    stats: { 'bank::q1': { ...createQuestionRecord({ attempts: 5, rightCount: 4, note: '备份' }), fingerprint: 'v2:abc' } },
    prefs: { ...DEFAULT_USER_PREFS, theme: 'dark', dailyGoal: 25 }, attemptLog: [entry(1)], sequentialCursors: { 'bank::cat': 3 },
    extraBanks: [], bankDependencies: [], ...overrides,
  };
}

// Minimal in-memory IDB. Readwrite snapshots roll back on abort and requests run in order.
class FakeStore {
  data = new Map<string, unknown>();
  constructor(readonly keyPath?: string) {}
}
class FakeFactory {
  dbs = new Map<string, { version: number; stores: Map<string, FakeStore> }>();
  failWrites = false;
  seed(name: string, stores: Record<string, { keyPath?: string; values: unknown[] }>) {
    const state = { version: 1, stores: new Map<string, FakeStore>() };
    for (const [storeName, def] of Object.entries(stores)) {
      const store = new FakeStore(def.keyPath);
      for (const value of def.values) {
        const key = def.keyPath ? String((value as Record<string, unknown>)[def.keyPath]) : String(store.data.size);
        store.data.set(key, structuredClone(value));
      }
      state.stores.set(storeName, store);
    }
    this.dbs.set(name, state);
  }
  open(name: string, version = 1) {
    const req: Record<string, any> = { result: undefined, error: null, transaction: null };
    queueMicrotask(() => {
      let state = this.dbs.get(name);
      const created = !state;
      if (!state) { state = { version, stores: new Map() }; this.dbs.set(name, state); }
      const upgrade = created || version > state.version;
      const db = new FakeDatabase(this, state);
      req.result = db;
      if (upgrade) {
        let aborted = false;
        req.transaction = { abort: () => { aborted = true; } };
        req.onupgradeneeded?.();
        if (aborted) {
          if (created) this.dbs.delete(name);
          req.onerror?.();
          return;
        }
        state.version = version;
      }
      req.onsuccess?.();
    });
    return req;
  }
}
class FakeDatabase {
  closed = false;
  onversionchange: (() => void) | null = null;
  onclose: (() => void) | null = null;
  readonly objectStoreNames: { contains(name: string): boolean };
  constructor(readonly factory: FakeFactory, readonly state: { version: number; stores: Map<string, FakeStore> }) {
    this.objectStoreNames = { contains: name => state.stores.has(name) };
  }
  createObjectStore(name: string, options?: { keyPath?: string }) {
    const store = new FakeStore(options?.keyPath);
    this.state.stores.set(name, store);
    return store;
  }
  close() { this.closed = true; }
  transaction(names: string | string[], mode: 'readonly' | 'readwrite' = 'readonly') {
    const list = Array.isArray(names) ? names : [names];
    if (this.closed) throw new DOMException('closed', 'InvalidStateError');
    for (const name of list) if (!this.state.stores.has(name)) throw new DOMException(name, 'NotFoundError');
    return new FakeTransaction(this.factory, this.state, list, mode);
  }
}
class FakeTransaction {
  oncomplete: (() => void) | null = null;
  onabort: (() => void) | null = null;
  error: unknown = null;
  active = true;
  private queue: Array<() => void> = [];
  private scheduled = false;
  private snapshot: Map<string, Map<string, unknown>>;
  constructor(readonly factory: FakeFactory, readonly state: { version: number; stores: Map<string, FakeStore> },
    readonly names: string[], readonly mode: 'readonly' | 'readwrite') {
    this.snapshot = new Map();
    if (mode === 'readwrite') for (const name of names) {
      this.snapshot.set(name, structuredClone(state.stores.get(name)!.data));
    }
  }
  objectStore(name: string) {
    const store = this.state.stores.get(name)!;
    return new FakeObjectStore(this, store);
  }
  enqueue(fn: () => void) {
    if (!this.active) return;
    this.queue.push(fn);
    this.pump();
  }
  private pump() {
    if (this.scheduled || !this.active) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.active) return;
      const fn = this.queue.shift();
      if (fn) {
        try { fn(); } catch (error) { this.abort(error); return; }
        this.pump();
      } else {
        queueMicrotask(() => {
          if (!this.active) return;
          this.active = false;
          this.oncomplete?.();
        });
      }
    });
  }
  abort(error: unknown = new DOMException('aborted', 'AbortError')) {
    if (!this.active) return;
    this.active = false;
    this.error = error;
    this.queue = [];
    for (const [name, data] of this.snapshot) this.state.stores.get(name)!.data = data;
    queueMicrotask(() => this.onabort?.());
  }
  failWrite() {
    if (this.mode === 'readwrite' && this.factory.failWrites) {
      this.abort(new DOMException('quota', 'QuotaExceededError'));
      return true;
    }
    return false;
  }
}
class FakeObjectStore {
  constructor(readonly tx: FakeTransaction, readonly store: FakeStore) {}
  request<T>(value?: T) {
    const req: Record<string, any> = { result: value, onsuccess: null, onerror: null };
    return req;
  }
  get(key: string) {
    const req = this.request<unknown>();
    this.tx.enqueue(() => {
      req.result = this.store.data.get(key);
      req.onsuccess?.();
    });
    return req;
  }
  getAll() {
    const req = this.request<unknown[]>([]);
    this.tx.enqueue(() => {
      req.result = structuredClone([...this.store.data.values()]);
      req.onsuccess?.();
    });
    return req;
  }
  put(value: unknown, key?: string) {
    const copy = structuredClone(value);
    const k = key ?? (value as Record<string, unknown>)[this.store.keyPath ?? ''];
    if (typeof k !== 'string') throw new DOMException('missing key', 'DataError');
    const req = this.request();
    this.tx.enqueue(() => {
      if (this.tx.failWrite()) return;
      this.store.data.set(k, copy);
      req.onsuccess?.();
    });
    return req;
  }
  delete(key: string) {
    const req = this.request();
    this.tx.enqueue(() => {
      if (this.tx.failWrite()) return;
      this.store.data.delete(key);
      req.onsuccess?.();
    });
    return req;
  }
  clear() {
    const req = this.request();
    this.tx.enqueue(() => {
      if (this.tx.failWrite()) return;
      this.store.data.clear();
      req.onsuccess?.();
    });
    return req;
  }
}

describe('学科工作区', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('旧偏好保留数学设置，严格验证学科名', () => {
    expect(preferences({ selectedBankIds: ['math'], theme: 'warm' })).toMatchObject({
      activeSubject: '', selectedBankIds: ['math'], theme: 'warm',
    });
    expect(preferences({ activeSubject: '大学化学' }).activeSubject).toBe('大学化学');
    expect(() => preferences({ activeSubject: false })).toThrow('prefs.activeSubject');
  });

  function workspace(banks: Bank[]) {
    vi.stubGlobal('window', { scrollTo: vi.fn(), __PORTABLE_QUIZ_MANIFEST__: {
      banks: banks.map(({ bankId, subject, fileName }) => ({ bankId, subject, fileName, chunkFile: `${bankId}.js`, totalCount: 1 })),
    } });
    return new AppState(vi.fn(), vi.fn(), { localStorage: new FakeLocalStorage(), indexedDB: null });
  }

  it.each([
    { ids: ['gone', 'chem'], subject: '大学化学', visible: ['chem'] },
    { ids: ['chem', 'math'], subject: ALL_SUBJECTS, visible: ['math', 'chem'] },
  ])('根据旧版选中的题库推断 $subject，保留原有筛选', async ({ ids, subject, visible }) => {
    const app = workspace([bank('math'), { ...bank('chem'), subject: ' 大学化学 ' }, bank('extra')]);
    const filters = { selectedBankIds: ids, selectedScopedCats: ['chem::c'], selectedOriginTypes: ['选择题'] };
    await app.storage.savePrefs({ ...app.prefs, ...filters });
    app.tags = ['反应'];
    await app.init();
    expect(app.prefs).toMatchObject({ activeSubject: subject, ...filters });
    expect(app.selectedIds).toEqual(visible);
    expect(app.tags).toEqual(['反应']);
  });

  it('学科和目录名均不能冒充全部学科', async () => {
    const app = workspace([bank('math'), { ...bank('explicit'), subject: ' __all__ ' },
      { ...bank('path'), subject: '', fileName: '__all__/path.json' }]);
    await app.init();
    expect(app.subjects.some(s => s.name === ALL_SUBJECTS)).toBe(false);
    expect(app.subjectBankIds('默认学科')).toEqual(['explicit', 'path']);
  });

  it('全部学科在仅剩一个或没有实际学科时回退', async () => {
    const app = workspace([bank('math'), bank('extra')]);
    await app.storage.savePrefs({ ...app.prefs, activeSubject: ALL_SUBJECTS });
    await app.init();
    expect(app.currentSubject).toBe('数学');
    app.entries.clear();
    expect(app.currentSubject).toBe('');
  });

  it('重复点击当前学科保留题库、章节、题型和标签', async () => {
    const app = workspace([bank('math'), bank('extra')]);
    await app.init();
    const filters = { selectedBankIds: ['math'], selectedScopedCats: ['math::c'], selectedOriginTypes: ['选择题'] };
    Object.assign(app.prefs, filters);
    app.tags = ['极限'];
    app.setSubject(app.currentSubject);
    expect(app.prefs).toMatchObject(filters);
    expect(app.tags).toEqual(['极限']);
  });

  it('导入其他学科时保存新题库但不改变当前筛选', async () => {
    const app = workspace([bank('math'), bank('extra')]);
    await app.init();
    const filters = { selectedBankIds: ['math'], selectedScopedCats: ['math::c'], selectedOriginTypes: ['选择题'] };
    Object.assign(app.prefs, filters);
    app.tags = ['极限'];
    await app.addBanks([{ ...bank('chem'), subject: '大学化学' }]);
    expect(app.prefs).toMatchObject(filters);
    expect(app.tags).toEqual(['极限']);
    const saved = await app.storage.loadData();
    expect(saved.prefs).toMatchObject(filters);
    expect(saved.extraBanks.map(b => b.bankId)).toEqual(['import:chem']);
  });

  it('离线包包含 mhchem 扩展', () => {
    expect(existsSync(new URL('../assets/vendor/katex/mhchem.min.js', import.meta.url))).toBe(true);
  });

  it('预留学科重载后仍隔离数学题，混合导入只选化学，全部学科保留手动选择', async () => {
    const math = { bankId: 'math', subject: ' 高等数学 ', fileName: 'math.json', chunkFile: 'math.js', totalCount: 3 };
    vi.stubGlobal('window', { scrollTo: vi.fn(), __PORTABLE_QUIZ_MANIFEST__: { banks: [math] } });
    const app = new AppState(vi.fn(), vi.fn(), { localStorage: new FakeLocalStorage(), indexedDB: null });
    await app.init();
    expect(app.currentSubject).toBe('高等数学');
    expect(app.selectedIds).toEqual(['math']);
    app.tags = ['极限'];
    app.setSubject('大学化学');
    expect(app.tags).toEqual([]);
    expect(app.selectedIds).toEqual([]);
    await app.savePrefs();
    await app.init();
    expect(app.currentSubject).toBe('大学化学');
    expect(app.subjects[1]).toEqual({ name: '大学化学', count: 0, bankIds: [], reserved: true });
    expect(app.config().bankIds).toEqual([]);
    await app.addBanks([{ ...bank('extra'), subject: '高等数学' }, { ...bank('chem'), subject: '大学化学' }]);
    expect(app.subjects[1]).toEqual({ name: '大学化学', count: 1, bankIds: ['import:chem'], reserved: false });
    expect((await app.storage.loadPrefs()).selectedBankIds).toEqual(['import:chem']);
    expect(app.config().bankIds).toEqual(['import:chem']);
    app.setSubject('高等数学');
    app.resetFilters(['import:chem']);
    expect(app.selectedIds).toEqual(['math', 'import:extra']);
    app.resetFilters(['math', 'import:chem']);
    expect(app.selectedIds).toEqual(['math']);
    app.setSubject(ALL_SUBJECTS);
    expect(app.selectedIds).toEqual(['math', 'import:extra', 'import:chem']);
    app.resetFilters([]);
    expect(app.selectedIds).toEqual([]);
  });

  it('刷新清单时选中新增的本地化学题库', async () => {
    const local = { bankId: 'chem', subject: '大学化学', fileName: 'local/chem.json', chunkFile: 'chem.js' };
    vi.stubGlobal('window', { scrollTo: vi.fn(), __PORTABLE_QUIZ_LOCAL_MANIFEST__: { banks: [local] } });
    const app = new AppState(vi.fn(), vi.fn(), { localStorage: new FakeLocalStorage(), indexedDB: null });
    app.setSubject('大学化学');
    await app.savePrefs();
    await app.init();
    expect(app.prefs.selectedBankIds).toEqual(['local:chem']);
    expect(app.config().bankIds).toEqual(['local:chem']);
  });

  it('真实离线 KaTeX + mhchem 渲染化学反应箭头与下标', () => {
    vi.stubGlobal('window', { katex });
    const result = renderMathToHtml(String.raw`\ce{H2SO4 + 2NaOH -> Na2SO4 + 2H2O}`);
    expect(result.engine).toBe('katex');
    expect(result.html).not.toMatch(/katex-error|\\ce/);
    expect(result.html).toContain('mrel x-arrow');
    expect(result.html).toContain('msupsub');
  });
});

describe('存储写入失败与单一后端', () => {
  it('写失败抛出类型化错误，健康状态降级，旧数据保留可读，不切换到空后端', async () => {
    const ls = new FakeLocalStorage();
    const adapter = createStorageAdapter({ localStorage: ls, indexedDB: null });
    await adapter.saveStats({ 'bank::q1': createQuestionRecord({ attempts: 2, note: '旧数据' }) });
    await adapter.ready();
    expect(adapter.health.status).toBe('persistent');
    const seen: string[] = [];
    adapter.onHealthChange(h => seen.push(h.status));

    ls.failWrites = true;
    await expect(adapter.saveStats({ 'bank::q1': createQuestionRecord({ attempts: 99 }) }))
      .rejects.toBeInstanceOf(StorageWriteError);
    await expect(adapter.saveStats({})).rejects.toMatchObject({ reason: 'quota_exceeded' });
    expect(adapter.mode).toBe('localstorage');
    expect(adapter.health.status).toBe('degraded');
    expect(adapter.health.lastError).toContain('quota_exceeded');
    expect(seen).toContain('degraded');
    ls.failWrites = false;
    expect((await adapter.loadStats())['bank::q1'].attempts).toBe(2);
  });

  it('满配额但仍可读的 localStorage 保持后端并可导出', async () => {
    const ls = new FakeLocalStorage();
    const first = createStorageAdapter({ localStorage: ls, indexedDB: null });
    await first.saveStats({ 'bank::q1': createQuestionRecord({ attempts: 7, note: '可导出' }) });
    ls.failWrites = true;
    const second = createStorageAdapter({ localStorage: ls, indexedDB: null });
    expect((await second.loadStats())['bank::q1'].note).toBe('可导出');
    expect(second.mode).toBe('localstorage');
    expect(second.health.status).toBe('degraded');
    const exported = await second.exportBackup();
    expect(exported.stats['bank::q1'].attempts).toBe(7);
    await expect(second.savePrefs(DEFAULT_USER_PREFS)).rejects.toBeInstanceOf(StorageWriteError);
    expect(second.mode).toBe('localstorage');
  });

  it('IndexedDB 运行时写失败回滚事务、保持 authoritative 后端并可继续读旧数据', async () => {
    const factory = new FakeFactory();
    const adapter = createStorageAdapter({ localStorage: new FakeLocalStorage(), indexedDB: factory as unknown as IDBFactory });
    await adapter.saveStats({ 'bank::q1': createQuestionRecord({ attempts: 3 }) });
    await adapter.saveActiveSession(session());
    expect(adapter.mode).toBe('indexeddb');
    factory.failWrites = true;
    await expect(adapter.saveStats({ 'bank::q1': createQuestionRecord({ attempts: 9 }) }))
      .rejects.toMatchObject({ reason: 'quota_exceeded' });
    expect(adapter.mode).toBe('indexeddb');
    expect(adapter.health.status).toBe('degraded');
    factory.failWrites = false;
    expect((await adapter.loadStats())['bank::q1'].attempts).toBe(3);
    expect((await adapter.loadActiveSession())?.id).toBe('s1');
  });
});

describe('原子提交与并发导入', () => {
  it('commitAnswer 单事务提交 stats/attemptLog/session/cursors，并幂等去重 attemptId', async () => {
    const ls = new FakeLocalStorage();
    const adapter = createStorageAdapter({ localStorage: ls, indexedDB: null });
    const attempt = { ...entry(1), attemptId: 's1:bank::q1', key: 'bank::q1', outcome: 'right' as const };
    const first = await adapter.commitAnswer({ attempt, activeSession: session('s1'), sequentialCursors: { c1: 2 } });
    expect(first).toBe(1);
    expect((await adapter.loadStats())['bank::q1'].attempts).toBe(1);
    expect((await adapter.loadAttemptLog()).length).toBe(1);
    expect((await adapter.loadActiveSession())?.id).toBe('s1');
    expect((await adapter.loadSequentialCursors()).c1).toBe(2);

    const duplicate = await adapter.commitAnswer({
      attempt: { ...attempt, ts: 9999, outcome: 'wrong' }, activeSession: null, sequentialCursors: { c1: 1, c2: 5 },
    });
    expect(duplicate).toBe(0);
    expect((await adapter.loadStats())['bank::q1'].attempts).toBe(1);
    expect((await adapter.loadAttemptLog()).length).toBe(1);
    expect(await adapter.loadActiveSession()).toBeNull();
    expect(await adapter.loadSequentialCursors()).toEqual({ c1: 2, c2: 5 });
  });

  it('提交失败时 stats/log/session 全部不变', async () => {
    const ls = new FakeLocalStorage();
    const adapter = createStorageAdapter({ localStorage: ls, indexedDB: null });
    await adapter.commitAnswer({ attempt: { ...entry(1), attemptId: 'a1', outcome: 'right' },
      activeSession: session('s1'), sequentialCursors: { c1: 1 } });
    ls.failWrites = true;
    await expect(adapter.commitAnswer({ attempt: { ...entry(2), attemptId: 'a2', outcome: 'wrong' },
      activeSession: null, sequentialCursors: { c1: 5 } })).rejects.toBeInstanceOf(StorageWriteError);
    ls.failWrites = false;
    expect((await adapter.loadStats())['bank::q1'].attempts).toBe(1);
    expect((await adapter.loadAttemptLog()).length).toBe(1);
    expect((await adapter.loadActiveSession())?.id).toBe('s1');
    expect((await adapter.loadSequentialCursors()).c1).toBe(1);
  });

  it('commitExamSettlement 原子写入全部作答并清除会话；重放不重复统计', async () => {
    const factory = new FakeFactory();
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: factory as unknown as IDBFactory });
    await adapter.saveActiveSession(session('exam'));
    const attempts = [
      { ...entry(1), attemptId: 'exam:bank::q1', key: 'bank::q1', outcome: 'right' as const },
      { ...entry(2), attemptId: 'exam:bank::q2', key: 'bank::q2', bankId: 'bank', outcome: 'dont_know' as const },
    ];
    expect(await adapter.commitExamSettlement({ attempts, activeSession: null })).toBe(2);
    expect(await adapter.loadActiveSession()).toBeNull();
    expect((await adapter.loadStats())['bank::q1'].attempts).toBe(1);
    expect((await adapter.loadAttemptLog()).length).toBe(2);
    expect(await adapter.commitExamSettlement({ attempts, activeSession: null })).toBe(0);
    expect((await adapter.loadStats())['bank::q2'].attempts).toBe(1);
    expect((await adapter.loadAttemptLog()).length).toBe(2);
  });

  it('并发 saveExtraBank 使用键级写入，不互相覆盖且不执行全量 clear', async () => {
    const factory = new FakeFactory();
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: factory as unknown as IDBFactory });
    await Promise.all([
      adapter.saveExtraBank(bank('import:a')),
      adapter.saveExtraBank(bank('import:b')),
      adapter.saveExtraBank(bank('import:c')),
      adapter.saveExtraBank(bank('import:a')),
    ]);
    const loaded = await adapter.loadExtraBanks();
    expect(loaded.map(b => b.bankId).sort()).toEqual(['import:a', 'import:b', 'import:c']);
    const v2 = factory.dbs.get('PocketQuizV2DB')!;
    // saveExtraBank must not call clear: unrelated pre-existing key stays.
    v2.stores.get('extra_banks')!.data.set('manual-keep', bank('manual-keep'));
    await adapter.saveExtraBank(bank('import:d'));
    expect(v2.stores.get('extra_banks')!.data.has('manual-keep')).toBe(true);
    expect((await adapter.loadExtraBanks()).map(b => b.bankId).sort()).toEqual(['import:a', 'import:b', 'import:c', 'import:d', 'manual-keep']);
  });
});

describe('备份校验、覆盖与合并', () => {
  it('拒绝裸 stats、缺失格式、字段损坏和未来版本', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    for (const bad of [
      { stats: { 'bank::q1': { attempts: 1 } } },
      { backupFormat: 'other', version: 2, stats: {} },
      backup({ version: 3 }),
      backup({ prefs: 'bad' }),
      backup({ attemptLog: 'bad' }),
      backup({ sequentialCursors: [] }),
      backup({ exportedAt: 'not-a-date' }),
      backup({ stats: { 'bad-key': { attempts: 1 } } }),
    ]) {
      const result = await adapter.importBackup(bad);
      expect(result.ok, JSON.stringify(bad).slice(0, 80)).toBe(false);
      expect(result.error).toBeTruthy();
    }
    const future = await adapter.importBackup(backup({ version: 9 }));
    expect(future.error).toContain('不支持的备份版本');
  });

  it('replace 原子覆盖全部字段并清除会话；写失败不改动旧数据', async () => {
    const ls = new FakeLocalStorage();
    const adapter = createStorageAdapter({ localStorage: ls, indexedDB: null });
    await adapter.saveStats({ 'old::Q1': createQuestionRecord({ attempts: 2 }) });
    await adapter.savePrefs({ ...DEFAULT_USER_PREFS, theme: 'warm' });
    await adapter.saveActiveSession(session('old'));
    await adapter.saveSequentialCursors({ old: 1 });
    await adapter.saveExtraBank(bank('import:old'));

    const replacement = backup({
      extraBanks: [bank('import:new')], sequentialCursors: { fresh: 4 },
      bankDependencies: [{ bankId: 'missing-bank', source: 'manifest', bankVersion: '1.0.0' }],
    });
    ls.failWrites = true;
    await expect(adapter.importBackup(replacement, { mode: 'replace' })).rejects.toBeInstanceOf(StorageWriteError);
    ls.failWrites = false;
    expect((await adapter.loadStats())['old::Q1'].attempts).toBe(2);
    expect((await adapter.loadActiveSession())?.id).toBe('old');

    const result = await adapter.importBackup(replacement, { mode: 'replace' });
    expect(result.ok).toBe(true);
    expect(result.missingBankDependencies).toEqual([{ bankId: 'missing-bank', source: 'manifest', bankVersion: '1.0.0' }]);
    expect((await adapter.loadStats())['old::Q1']).toBeUndefined();
    expect((await adapter.loadStats())['bank::q1'].attempts).toBe(5);
    expect((await adapter.loadPrefs()).theme).toBe('dark');
    expect(await adapter.loadActiveSession()).toBeNull();
    expect(await adapter.loadSequentialCursors()).toEqual({ fresh: 4 });
    expect((await adapter.loadExtraBanks()).map(b => b.bankId)).toEqual(['import:new']);
  });

  it('合并未作答题时同时保留本地收藏和备份的手动掌握', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    await adapter.saveStats({ 'bank::q1': createQuestionRecord({ isFavorite: true, favoritedAt: 100 }) });
    const incoming = backup({ stats: { 'bank::q1': createQuestionRecord({ manualMastered: true }) }, attemptLog: [] });
    expect((await adapter.importBackup(incoming, { mode: 'merge' })).ok).toBe(true);
    expect((await adapter.loadStats())['bank::q1']).toMatchObject({
      attempts: 0, lastPracticedAt: 0, isFavorite: true, favoritedAt: 100, manualMastered: true,
    });
  });

  it('合并取双方收藏的并集和最新收藏时间，不按作答时间覆盖', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    await adapter.saveStats({
      'bank::local': createQuestionRecord({ isFavorite: true, favoritedAt: 100 }),
      'bank::remote': createQuestionRecord({ lastPracticedAt: 400 }),
      'bank::both': createQuestionRecord({ isFavorite: true, favoritedAt: 300 }),
    });
    const incoming = backup({ stats: {
      'bank::local': createQuestionRecord({ lastPracticedAt: 400 }),
      'bank::remote': createQuestionRecord({ isFavorite: true, favoritedAt: 200 }),
      'bank::both': createQuestionRecord({ isFavorite: true, favoritedAt: 150, lastPracticedAt: 400 }),
    } });
    expect((await adapter.importBackup(incoming, { mode: 'merge' })).ok).toBe(true);
    expect(await adapter.loadStats()).toMatchObject({
      'bank::local': { isFavorite: true, favoritedAt: 100 },
      'bank::remote': { isFavorite: true, favoritedAt: 200 },
      'bank::both': { isFavorite: true, favoritedAt: 300 },
    });
  });

  it('merge 取最新记录与最大值、拼接笔记、去重流水、保留本地偏好和会话', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    const localSession = session('live');
    await adapter.saveStats({
      'bank::q1': createQuestionRecord({ attempts: 2, rightCount: 1, lastPracticedAt: 100, note: '本地笔记',
        fingerprint: 'v2:one' }),
      'bank::q2': createQuestionRecord({ attempts: 1, note: '仅本地' }),
    });
    await adapter.savePrefs({ ...DEFAULT_USER_PREFS, theme: 'warm', dailyGoal: 10 });
    await adapter.saveActiveSession(localSession);
    await adapter.saveSequentialCursors({ 'bank::cat': 7 });
    await adapter.saveExtraBank(bank('import:local'));
    await adapter.saveAttemptLog([
      entry(1, { attemptId: 'dup:1', ts: 100, outcome: 'right' }),
      entry(2, { ts: 200, key: 'bank::q2', outcome: 'wrong' }),
    ]);
    const incoming = backup({
      stats: {
        'bank::q1': createQuestionRecord({ attempts: 3, rightCount: 3, lastPracticedAt: 300, note: '备份笔记',
          fingerprint: 'v2:two' }),
        'bank::q3': createQuestionRecord({ attempts: 4 }),
      },
      prefs: { ...DEFAULT_USER_PREFS, theme: 'dark', dailyGoal: 99 },
      attemptLog: [
        entry(1, { attemptId: 'dup:1', ts: 100, outcome: 'right' }),
        entry(2, { ts: 200, key: 'bank::q2', outcome: 'wrong' }), // 与本地旧流水 (ts,key,outcome) 重复
        entry(3, { attemptId: 'new:3', ts: 300, outcome: 'wrong' }),
      ],
      sequentialCursors: { 'bank::cat': 3, 'bank::other': 2 },
      extraBanks: [bank('import:remote')],
    });
    const result = await adapter.importBackup(incoming, { mode: 'merge' });
    expect(result.ok).toBe(true);
    const stats = await adapter.loadStats();
    expect(stats['bank::q1'].attempts).toBe(3);
    expect(stats['bank::q1'].rightCount).toBe(3);
    expect(stats['bank::q1'].fingerprint).toBe('v2:two');
    expect(stats['bank::q1'].note).toContain('本地笔记');
    expect(stats['bank::q1'].note).toContain('备份笔记');
    expect(stats['bank::q2'].note).toBe('仅本地');
    expect(stats['bank::q3'].attempts).toBe(4);
    expect((await adapter.loadPrefs()).theme).toBe('warm');
    expect((await adapter.loadPrefs()).dailyGoal).toBe(10);
    expect((await adapter.loadActiveSession())?.id).toBe('live');
    expect(await adapter.loadSequentialCursors()).toEqual({ 'bank::cat': 7, 'bank::other': 2 });
    const log = await adapter.loadAttemptLog();
    expect(log.length).toBe(3);
    expect(log.map(e => e.attemptId)).toEqual(['dup:1', undefined, 'new:3']);
    expect((await adapter.loadExtraBanks()).map(b => b.bankId).sort()).toEqual(['import:local', 'import:remote']);
  });

  it('导出包含 activeSession、extraBanks 与 bankDependencies', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    adapter.setBankDependencies([{ bankId: 'official', source: 'manifest', bankVersion: '2.0' }]);
    await adapter.saveStats({ 'official::Q1': createQuestionRecord({ attempts: 1 }), 'import:x::Q1': createQuestionRecord({ attempts: 1 }) });
    await adapter.saveActiveSession(session('active'));
    await adapter.saveExtraBank(bank('import:x'));
    const exported = await adapter.exportBackup();
    expect(exported.activeSession?.id).toBe('active');
    expect(exported.extraBanks.map(b => b.bankId)).toEqual(['import:x']);
    expect(exported.bankDependencies).toEqual(expect.arrayContaining([
      { bankId: 'official', source: 'manifest', bankVersion: '2.0' },
      { bankId: 'import:x', source: 'import', bankVersion: '1' },
    ]));
  });
});

describe('V1 迁移账本、旧导入题库与损坏数据保护', () => {
  it('迁移完成后重置记录不会让 v1 数据复活', async () => {
    const ls = new FakeLocalStorage();
    ls.setItem(STORAGE_KEYS.v1Stats, JSON.stringify({ 'bank::q1': { attempts: 4, inWrongBook: true } }));
    ls.setItem(STORAGE_KEYS.v1Prefs, JSON.stringify({ theme: 'dark' }));
    const first = createStorageAdapter({ localStorage: ls, indexedDB: null });
    expect(await first.migrateV1ToV2()).toBe(true);
    expect((await first.loadStats())['bank::q1'].attempts).toBe(4);
    await first.resetProgress();
    expect(Object.keys(await first.loadStats())).toEqual([]);
    expect((await first.loadPrefs()).theme).toBe('dark');

    const second = createStorageAdapter({ localStorage: ls, indexedDB: null });
    expect(await second.migrateV1ToV2()).toBe(false);
    expect(Object.keys(await second.loadStats())).toEqual([]);
    // v1 原始键保持不被删除
    expect(ls.getItem(STORAGE_KEYS.v1Stats)).not.toBeNull();
  });

  it('迁移读取错误不被吞掉，健康状态降级', async () => {
    const ls = new FakeLocalStorage();
    ls.setItem(STORAGE_KEYS.v1Stats, JSON.stringify({ 'bank::q1': { attempts: 1 } }));
    ls.failKey = STORAGE_KEYS.v1Stats;
    const adapter = createStorageAdapter({ localStorage: ls, indexedDB: null });
    await expect(adapter.migrateV1ToV2()).rejects.toBeInstanceOf(DOMException);
    expect(adapter.health.status).toBe('degraded');
    expect(adapter.health.lastError).toBeTruthy();
  });

  it('V1 IndexedDB 导入题库与关联学习记录迁移到 import: 命名空间', async () => {
    const factory = new FakeFactory();
    const legacyBank = {
      bankId: 'legacy', title: '旧版导入', fileName: 'legacy.json', bankVersion: '1.0', subject: '数学',
      questions: [{ id: 'Q1', stem: '旧题', kind: 'choice', options: ['甲', '乙'], answer: 'A' }],
    };
    factory.seed('PortableQuizExtraBanksDB', {
      extra_banks: { keyPath: 'bankId', values: [legacyBank] },
    });
    const ls = new FakeLocalStorage();
    ls.setItem(STORAGE_KEYS.v1Stats, JSON.stringify({ 'legacy::Q1': { attempts: 6, inWrongBook: true } }));
    const adapter = createStorageAdapter({ localStorage: ls, indexedDB: factory as unknown as IDBFactory });
    expect(await adapter.migrateV1ToV2()).toBe(true);
    const banks = await adapter.loadExtraBanks();
    expect(banks.map(b => b.bankId)).toEqual(['import:legacy']);
    expect(banks[0].questions[0].bankId).toBe('import:legacy');
    const stats = await adapter.loadStats();
    expect(stats[makeQuestionKey('import:legacy', 'Q1')].attempts).toBe(6);
    expect(stats['legacy::Q1']).toBeUndefined();
    // 第二次迁移不重复导入
    const again = createStorageAdapter({ localStorage: ls, indexedDB: factory as unknown as IDBFactory });
    expect(await again.migrateV1ToV2()).toBe(false);
    expect((await again.loadExtraBanks()).length).toBe(1);
  });

  it('损坏 JSON / 未来结构不会被当作空数据覆盖，并提示 corrupt', async () => {
    const ls = new FakeLocalStorage();
    ls.setItem(STORAGE_KEYS.stats, '{broken-json');
    const adapter = createStorageAdapter({ localStorage: ls, indexedDB: null });
    await expect(adapter.loadStats()).rejects.toThrow();
    expect(adapter.health.status).toBe('corrupt');
    await expect(adapter.saveStats({})).rejects.toBeInstanceOf(StorageWriteError);
    expect(adapter.health.status).toBe('corrupt');
    expect(ls.getItem(STORAGE_KEYS.stats)).toBe('{broken-json');

    const ls2 = new FakeLocalStorage();
    ls2.setItem(STORAGE_KEYS.stats, JSON.stringify({ 'bank::q1': { attempts: 'not-a-number' } }));
    const bad = createStorageAdapter({ localStorage: ls2, indexedDB: null });
    await expect(bad.loadStats()).rejects.toThrow();
    expect(bad.health.status).toBe('corrupt');
  });

  it('保留 QuestionRecord 上未知的未来字段', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    const future = { ...createQuestionRecord({ attempts: 2 }), futureField: { nested: [1, 2] }, another: 'keep' };
    await adapter.saveStats({ 'bank::q1': future as never });
    const loaded = (await adapter.loadStats())['bank::q1'] as unknown as Record<string, unknown>;
    expect(loaded.futureField).toEqual({ nested: [1, 2] });
    expect(loaded.another).toBe('keep');
  });
});
