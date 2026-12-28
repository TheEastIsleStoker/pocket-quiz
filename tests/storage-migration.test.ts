/**
 * Pocket Quiz V2.0 — 存储层测试
 * 覆盖：v1 → v2 迁移、迁移幂等、v2 优先级、流水上限、备份导出 / 导入、
 * prototype pollution 防护、内存后端。
 */

import { describe, it, expect } from 'vitest';
import {
  createStorageAdapter,
  isSafeKey,
  migrateV1StatsRecord,
} from '../src/storage/storage-adapter';
import type { StorageLike } from '../src/storage/storage-adapter';
import { STORAGE_KEYS, DEFAULT_EASE_FACTOR, MAX_ATTEMPT_LOG, DEFAULT_USER_PREFS } from '../src/types';
import type { AttemptLogEntry, PersistedSession, SessionConfig, StatsMap, UserPrefs } from '../src/types';

/** 假 localStorage，避免依赖真实浏览器 */
class FakeLocalStorage implements StorageLike {
  private readonly map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }
}

/** 构造一条流水 */
function makeEntry(index: number): AttemptLogEntry {
  return {
    ts: 1_700_000_000_000 + index,
    key: `bank::q${index}`,
    bankId: 'bank',
    category: '一、函数、极限与连续',
    tags: ['标签' + (index % 7)],
    outcome: index % 2 === 0 ? 'right' : 'wrong',
  };
}

/** 构造一条最小可用的会话配置 */
function makeConfig(): SessionConfig {
  return {
    mode: 'random',
    bankIds: ['bank'],
    selectedScopedCats: ['all'],
    originTypes: ['all'],
    tags: [],
    tier: 10,
    smartWeight: true,
    shuffleOptions: false,
    proofMode: 'no_proof',
    skipMastered: false,
    onlyUnseen: false,
  };
}

/** 构造一个持久化会话 */
function makeSession(): PersistedSession {
  return {
    version: 2,
    id: 'session-1',
    title: '测试会话',
    mode: 'random',
    config: makeConfig(),
    items: [],
    currentIndex: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_500,
    flaggedKeys: [],
    finished: false,
  };
}

describe('isSafeKey', () => {
  it('拦截原型污染相关 key', () => {
    expect(isSafeKey('__proto__')).toBe(false);
    expect(isSafeKey('constructor')).toBe(false);
    expect(isSafeKey('prototype')).toBe(false);
  });

  it('普通 key 放行', () => {
    expect(isSafeKey('normal-key')).toBe(true);
    expect(isSafeKey('bank::q1')).toBe(true);
  });
});

describe('migrateV1StatsRecord', () => {
  it('补齐 v2 字段并给出默认难度因子', () => {
    const rec = migrateV1StatsRecord({
      attempts: 3,
      rightCount: 2,
      wrongStreak: 1,
      totalWrong: 1,
      inWrongBook: false,
      wrongReason: '',
      addedAt: 123,
      note: '备注',
    });
    expect(rec.attempts).toBe(3);
    expect(rec.rightCount).toBe(2);
    expect(rec.rightStreak).toBe(0);
    expect(rec.wbRightStreak).toBe(0);
    expect(rec.graduatedCount).toBe(0);
    expect(rec.lastPracticedAt).toBe(0);
    expect(rec.nextReviewAt).toBe(0);
    expect(rec.intervalDays).toBe(0);
    expect(rec.easeFactor).toBe(DEFAULT_EASE_FACTOR);
    expect(rec.easeFactor).toBe(2.5);
    expect(rec.wrongReason).toBe('');
    expect(rec.note).toBe('备注');
  });

  it('归一 wrongReason', () => {
    expect(migrateV1StatsRecord({ inWrongBook: true, wrongReason: 'manual' }).wrongReason).toBe('manual');
    expect(migrateV1StatsRecord({ inWrongBook: true }).wrongReason).toBe('auto');
    expect(migrateV1StatsRecord({ inWrongBook: false, wrongReason: '' }).wrongReason).toBe('');
    expect(migrateV1StatsRecord({ inWrongBook: false, wrongReason: '乱写' }).wrongReason).toBe('');
  });
});

describe('v1 → v2 自动迁移', () => {
  it('把 v1 的 stats / prefs 迁移到 v2', async () => {
    const ls = new FakeLocalStorage();
    ls.setItem(
      STORAGE_KEYS.v1Stats,
      JSON.stringify({
        'bank::q1': {
          attempts: 4,
          rightCount: 3,
          wrongStreak: 0,
          totalWrong: 1,
          inWrongBook: true,
          wrongReason: 'manual',
          addedAt: 999,
          note: '旧记录',
        },
      }),
    );
    ls.setItem(
      STORAGE_KEYS.v1Prefs,
      JSON.stringify({ theme: 'dark', dailyGoal: 40, unknownField: '丢弃' }),
    );

    const adapter = createStorageAdapter({ localStorage: ls, indexedDB: null });
    expect(adapter.mode).toBe('localstorage');

    expect(await adapter.migrateV1ToV2()).toBe(true);

    const stats = await adapter.loadStats();
    const rec = stats['bank::q1'];
    expect(rec).toBeDefined();
    expect(rec.attempts).toBe(4);
    expect(rec.rightCount).toBe(3);
    expect(rec.inWrongBook).toBe(true);
    expect(rec.wrongReason).toBe('manual');
    expect(rec.easeFactor).toBe(2.5);
    expect(rec.rightStreak).toBe(0);
    expect(rec.wbRightStreak).toBe(0);
    expect(rec.graduatedCount).toBe(0);
    expect(rec.lastPracticedAt).toBe(0);
    expect(rec.nextReviewAt).toBe(0);
    expect(rec.intervalDays).toBe(0);
    expect(rec.note).toBe('旧记录');

    const prefs = await adapter.loadPrefs();
    expect(prefs.theme).toBe('dark');
    expect(prefs.dailyGoal).toBe(40);
    // 未知字段丢弃，缺失字段取默认值
    expect('unknownField' in prefs).toBe(false);
    expect(prefs.fontSize).toBe(DEFAULT_USER_PREFS.fontSize);
    expect(prefs.wbDrillTier).toBe(DEFAULT_USER_PREFS.wbDrillTier);

    // v1 键保留，不删除用户数据
    expect(ls.getItem(STORAGE_KEYS.v1Stats)).not.toBeNull();
    expect(ls.getItem(STORAGE_KEYS.v1Prefs)).not.toBeNull();
  });

  it('迁移幂等：第二次调用返回 false 且不覆盖 v2 数据', async () => {
    const ls = new FakeLocalStorage();
    ls.setItem(STORAGE_KEYS.v1Stats, JSON.stringify({ 'bank::q1': { attempts: 1 } }));
    ls.setItem(STORAGE_KEYS.v1Prefs, JSON.stringify({ theme: 'warm' }));

    const adapter = createStorageAdapter({ localStorage: ls, indexedDB: null });
    expect(await adapter.migrateV1ToV2()).toBe(true);
    expect(await adapter.migrateV1ToV2()).toBe(false);

    const stats = await adapter.loadStats();
    expect(stats['bank::q1'].attempts).toBe(1);
    expect((await adapter.loadPrefs()).theme).toBe('warm');
  });

  it('v2 已有数据时以 v2 为准，不被 v1 覆盖', async () => {
    const ls = new FakeLocalStorage();
    ls.setItem(STORAGE_KEYS.v1Stats, JSON.stringify({ 'bank::q1': { attempts: 1 } }));
    ls.setItem(STORAGE_KEYS.v1Prefs, JSON.stringify({ theme: 'warm' }));

    const adapter = createStorageAdapter({ localStorage: ls, indexedDB: null });
    await adapter.saveStats({ 'bank::q1': { ...migrateV1StatsRecord({}), attempts: 42 } });
    await adapter.savePrefs({ ...DEFAULT_USER_PREFS, theme: 'dark' });

    expect(await adapter.migrateV1ToV2()).toBe(false);

    const stats = await adapter.loadStats();
    expect(stats['bank::q1'].attempts).toBe(42);
    expect((await adapter.loadPrefs()).theme).toBe('dark');
  });
});

describe('作答流水上限', () => {
  it('saveAttemptLog 只保留最新 5000 条', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    const entries: AttemptLogEntry[] = [];
    for (let i = 0; i < MAX_ATTEMPT_LOG + 1000; i += 1) entries.push(makeEntry(i));

    await adapter.saveAttemptLog(entries);
    const log = await adapter.loadAttemptLog();
    expect(log.length).toBe(MAX_ATTEMPT_LOG);
    expect(log[0].key).toBe('bank::q1000');
    expect(log[log.length - 1].key).toBe(`bank::q${MAX_ATTEMPT_LOG + 999}`);
  });

  it('appendAttemptLog 追加后裁剪到最新 5000 条', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    const entries: AttemptLogEntry[] = [];
    for (let i = 0; i < MAX_ATTEMPT_LOG; i += 1) entries.push(makeEntry(i));
    await adapter.saveAttemptLog(entries);

    const result = await adapter.appendAttemptLog(makeEntry(MAX_ATTEMPT_LOG));
    expect(result.length).toBe(MAX_ATTEMPT_LOG);
    expect(result[0].key).toBe('bank::q1');
    expect(result[result.length - 1].key).toBe(`bank::q${MAX_ATTEMPT_LOG}`);

    const stored = await adapter.loadAttemptLog();
    expect(stored.length).toBe(MAX_ATTEMPT_LOG);
    expect(stored[stored.length - 1].key).toBe(`bank::q${MAX_ATTEMPT_LOG}`);
  });
});

describe('备份导出', () => {
  it('同时包含 stats / prefs / attemptLog / sequentialCursors', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    await adapter.saveStats({ 'bank::q1': migrateV1StatsRecord({ attempts: 2 }) });
    await adapter.savePrefs({ ...DEFAULT_USER_PREFS, dailyGoal: 33 });
    await adapter.saveAttemptLog([makeEntry(1), makeEntry(2)]);
    await adapter.saveSequentialCursors({ 'bank::cat1': 7 });

    const backup = await adapter.exportBackup();
    expect(backup.backupFormat).toBe('portable-quiz-backup-v2');
    expect(backup.version).toBe(2);
    expect(typeof backup.exportedAt).toBe('string');
    expect(Number.isNaN(Date.parse(backup.exportedAt))).toBe(false);
    expect(backup.stats['bank::q1'].attempts).toBe(2);
    expect(backup.prefs.dailyGoal).toBe(33);
    expect(backup.attemptLog.length).toBe(2);
    expect(backup.sequentialCursors['bank::cat1']).toBe(7);
    expect(Array.isArray(backup.extraBanks)).toBe(true);
  });
});

describe('备份导入', () => {
  it('v2 备份可同时恢复 stats 与 prefs（修复 v1 丢失 prefs 的 bug）以及流水、游标', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    const backup = {
      backupFormat: 'portable-quiz-backup-v2',
      version: 2,
      exportedAt: new Date().toISOString(),
      stats: { 'bank::q1': { attempts: 5, rightCount: 4, note: '备份' } },
      prefs: { ...DEFAULT_USER_PREFS, theme: 'dark', dailyGoal: 25 },
      attemptLog: [makeEntry(1)],
      sequentialCursors: { 'bank::cat1': 3 },
    };

    const result = await adapter.importBackup(backup);
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.restoredStats).toBe(1);
    expect(result.restoredAttempts).toBe(1);
    expect(result.stats['bank::q1'].attempts).toBe(5);
    expect(result.stats['bank::q1'].note).toBe('备份');
    expect(result.prefs.theme).toBe('dark');
    expect(result.prefs.dailyGoal).toBe(25);
    expect(result.attemptLog.length).toBe(1);
    expect(result.sequentialCursors['bank::cat1']).toBe(3);

    // 导入后存储中确实同步恢复
    const stats = await adapter.loadStats();
    expect(stats['bank::q1'].attempts).toBe(5);
    const prefs = await adapter.loadPrefs();
    expect(prefs.theme).toBe('dark');
    expect(prefs.dailyGoal).toBe(25);
    expect((await adapter.loadAttemptLog()).length).toBe(1);
    expect((await adapter.loadSequentialCursors())['bank::cat1']).toBe(3);
  });

  it('兼容 v1 老备份（无 attemptLog / sequentialCursors）', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    const v1Backup = {
      backupFormat: 'portable-quiz-backup-v1',
      exportedAt: new Date().toISOString(),
      stats: { 'bank::q1': { attempts: 3, inWrongBook: true } },
      prefs: { theme: 'warm' },
    };

    const result = await adapter.importBackup(v1Backup);
    expect(result.ok).toBe(true);
    expect(result.restoredStats).toBe(1);
    expect(result.restoredAttempts).toBe(0);
    expect(result.stats['bank::q1'].attempts).toBe(3);
    expect(result.stats['bank::q1'].wrongReason).toBe('auto');
    expect(result.prefs.theme).toBe('warm');
    expect(result.prefs.fontSize).toBe(DEFAULT_USER_PREFS.fontSize);
    expect(result.attemptLog).toEqual([]);
  });

  it('非法备份返回 ok:false 且带中文错误，不抛异常', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });

    const notObject = await adapter.importBackup(null);
    expect(notObject.ok).toBe(false);
    expect(notObject.error).toBe('不是有效的学习备份文件');
    expect(notObject.restoredStats).toBe(0);
    expect(notObject.restoredAttempts).toBe(0);
    expect(notObject.prefs.theme).toBe(DEFAULT_USER_PREFS.theme);

    const arrayStats = await adapter.importBackup({ stats: [] });
    expect(arrayStats.ok).toBe(false);
    expect(arrayStats.error).toBe('不是有效的学习备份文件');

    const noStats = await adapter.importBackup({ backupFormat: 'portable-quiz-backup-v2' });
    expect(noStats.ok).toBe(false);
    expect(noStats.error).toBe('不是有效的学习备份文件');

    const garbage = await adapter.importBackup('not-a-backup');
    expect(garbage.ok).toBe(false);
    expect(garbage.error).toBe('不是有效的学习备份文件');
  });
});

describe('prototype pollution 防护', () => {
  it('导入含 __proto__ 键的 stats 不会污染 Object.prototype', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    const malicious = JSON.parse(
      '{"__proto__":{"attempts":1,"polluted":"yes"},"constructor":{"polluted":"yes"},"good::q1":{"attempts":2}}',
    );

    const result = await adapter.importBackup({
      backupFormat: 'portable-quiz-backup-v2',
      version: 2,
      exportedAt: new Date().toISOString(),
      stats: malicious,
      prefs: { ...DEFAULT_USER_PREFS },
      attemptLog: [],
      sequentialCursors: {},
    });
    expect(result.ok).toBe(true);
    expect(Object.keys(result.stats)).toEqual(['good::q1']);
    expect(result.stats['good::q1'].attempts).toBe(2);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object.prototype as unknown as Record<string, unknown>).polluted).toBeUndefined();

    const stats = await adapter.loadStats();
    expect(Object.keys(stats)).toEqual(['good::q1']);
  });

  it('保存带危险 key 的 stats 也不会污染原型', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    const polluted = Object.create(null) as StatsMap;
    polluted['__proto__'] = migrateV1StatsRecord({ attempts: 1 });
    polluted['normal'] = migrateV1StatsRecord({ attempts: 2 });

    await adapter.saveStats(polluted);
    const stats = await adapter.loadStats();
    expect(Object.keys(stats)).toEqual(['normal']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('内存后端', () => {
  it('无 localStorage / IndexedDB 时使用内存模式且读写一致', async () => {
    const adapter = createStorageAdapter({ localStorage: null, indexedDB: null });
    expect(adapter.mode).toBe('memory');

    await adapter.saveStats({ 'bank::q1': migrateV1StatsRecord({ attempts: 2, note: '内存' }) });
    const stats = await adapter.loadStats();
    expect(stats['bank::q1'].attempts).toBe(2);
    expect(stats['bank::q1'].note).toBe('内存');

    const prefs: UserPrefs = { ...DEFAULT_USER_PREFS, theme: 'warm', dailyGoal: 12 };
    await adapter.savePrefs(prefs);
    expect((await adapter.loadPrefs()).theme).toBe('warm');
    expect((await adapter.loadPrefs()).dailyGoal).toBe(12);

    await adapter.appendAttemptLog(makeEntry(1));
    expect((await adapter.loadAttemptLog()).length).toBe(1);

    await adapter.saveSequentialCursors({ 'bank::cat1': 9 });
    expect((await adapter.loadSequentialCursors())['bank::cat1']).toBe(9);

    await adapter.saveActiveSession(makeSession());
    const session = await adapter.loadActiveSession();
    expect(session).not.toBeNull();
    expect(session?.id).toBe('session-1');

    await adapter.saveActiveSession(null);
    expect(await adapter.loadActiveSession()).toBeNull();
  });

  it('localStorage 后端可保存与清理导入题库', async () => {
    const ls = new FakeLocalStorage();
    const adapter = createStorageAdapter({ localStorage: ls, indexedDB: null });
    const bank = {
      bankId: 'custom-1',
      bankVersion: '1',
      subject: '数学',
      title: '自定义题库',
      baseTitle: '自定义题库',
      description: '',
      fileName: 'custom.json',
      source: 'import',
      questions: [],
      issues: [],
    } as const;

    await adapter.saveExtraBank(bank as never);
    const banks = await adapter.loadExtraBanks();
    expect(banks.length).toBe(1);
    expect(banks[0].bankId).toBe('custom-1');

    await adapter.clearExtraBanks();
    expect((await adapter.loadExtraBanks()).length).toBe(0);
  });
});
