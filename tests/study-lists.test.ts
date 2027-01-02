import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQuestionRecord } from '../src/types';
import type { Bank, Question, SessionConfig } from '../src/types';
import { preferences } from '../src/storage/validation';
import { search } from '../src/ui/dom';
import { flushNoteDrafts, noteEditor } from '../src/ui/question';
import { summarizeTodayAttempts } from '../src/ui/browse-view';
import { candidates, keyOf } from '../src/ui/round';
import type { AppState } from '../src/ui/state';

// Only the form events and attachment state matter here; no layout engine required.
class Control {
  isConnected = true;
  value = '';
  oninput?: () => void;
  onblur?: () => void;
  append() {}
  setAttribute() {}
  typeText(value: string) {
    this.value = value;
    this.oninput?.();
  }
}

let textarea: Control;
beforeEach(() => {
  vi.stubGlobal('document', {
    createElement(tag: string) {
      const control = new Control();
      if (tag === 'textarea') textarea = control;
      return control;
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('学习列表', () => {
  it('重建编辑器不会丢失未失焦的草稿，同题号的不同题库分别保存，延迟失焦不会覆盖新笔记', () => {
    const a = { bankId: 'a', id: '1' } as Question;
    const b = { bankId: 'b', id: '1' } as Question;
    const stats = { [keyOf(a)]: { note: '原笔记' }, [keyOf(b)]: { note: '待删除' } };
    const note = vi.fn((q: Question, text: string) => { stats[keyOf(q)].note = text; });
    const app = { stats, note } as unknown as AppState;
    noteEditor(app, a);
    const old = textarea;
    old.typeText('草稿');
    noteEditor(app, b);
    textarea.typeText('');
    noteEditor(app, a);
    expect(textarea.value).toBe('草稿');
    textarea.typeText('新版');
    flushNoteDrafts(app);
    old.onblur?.();
    flushNoteDrafts(app);
    expect(stats[keyOf(a)].note).toBe('新版');
    expect(stats[keyOf(b)].note).toBe('');
    expect(note).toHaveBeenCalledTimes(2);
  });

  it('立即操作使最新检索生效一次，离开视图后待执行的检索不再触发', () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
    const change = vi.fn();
    const input = search('检索', 180, change);
    const control = input as unknown as Control;
    control.typeText('旧');
    control.typeText('  New  ');
    input.flush();
    expect(change).toHaveBeenCalledWith('new');
    vi.advanceTimersByTime(200);
    control.typeText('离开');
    input.cancel();
    vi.advanceTimersByTime(200);
    expect(change).toHaveBeenCalledTimes(1);
  });

  it.each(['random', 'sequential'] as const)('%s 跳过从未作答的手动掌握题，保留普通收藏题', mode => {
    const bank = { bankId: 'b', questions: ['manual', 'favorite'].map((id, orderIndex) => ({
      bankId: 'b', id, orderIndex, kind: 'choice',
    })) } as Bank;
    const stats = {
      'b::manual': createQuestionRecord({ manualMastered: true }),
      'b::favorite': createQuestionRecord({ isFavorite: true }),
    };
    const config: SessionConfig = {
      mode, bankIds: ['b'], selectedScopedCats: ['all'], originTypes: ['all'], tags: [],
      tier: 'all', smartWeight: true, shuffleOptions: false, proofMode: 'no_proof',
      skipMastered: true, onlyUnseen: false,
    };
    expect(candidates([bank], config, stats, {}, 1000).map(q => q.id)).toEqual(['favorite']);
  });

  it('随机抽题模式支持仅抽未做新题与排除已掌握，并持久化偏好设置', () => {
    const now = 1_700_000_000_000;
    const mk = (id: string, orderIndex: number): Question => ({
      bankId: 'b', bankTitle: '测试库', id, orderIndex,
      kind: 'choice', mode: 'single', originType: '选择题', category: 'C1', tags: [],
      sourceRef: '', stem: id, options: [{ id: 'A', text: '1' }, { id: 'B', text: '2' }],
      correctOptionIds: ['A'], explanation: '', fingerprint: id,
    });
    const bank = { bankId: 'b', questions: [mk('unseen', 0), mk('mastered', 1), mk('shaky', 2), mk('wrong', 3), mk('due', 4)] } as unknown as Bank;
    const stats = {
      'b::mastered': createQuestionRecord({ attempts: 1, rightCount: 1, rightStreak: 1, nextReviewAt: now + 86_400_000 }),
      'b::shaky': createQuestionRecord({ attempts: 1, wrongStreak: 1, totalWrong: 1 }),
      'b::wrong': createQuestionRecord({ attempts: 2, wrongStreak: 2, totalWrong: 2, inWrongBook: true }),
      'b::due': createQuestionRecord({ attempts: 1, rightCount: 1, rightStreak: 1, nextReviewAt: now - 1000 }),
    };
    const baseCfg: SessionConfig = {
      mode: 'random', bankIds: ['b'], selectedScopedCats: ['all'], originTypes: ['all'], tags: [],
      tier: 'all', smartWeight: true, shuffleOptions: false, proofMode: 'no_proof',
      skipMastered: false, onlyUnseen: false,
    };

    expect(candidates([bank], { ...baseCfg, onlyUnseen: true }, stats, {}, now).map(q => q.id)).toEqual(['unseen']);
    expect(candidates([bank], { ...baseCfg, skipMastered: true }, stats, {}, now).map(q => q.id)).toEqual(['unseen', 'shaky', 'wrong', 'due']);

    const saved = preferences({ randomOnlyUnseen: true, randomSkipMastered: true });
    expect(saved.randomOnlyUnseen).toBe(true);
    expect(saved.randomSkipMastered).toBe(true);
  });

  it('按本地日期汇总今日作答题目、次数与最近结果', () => {
    const now = new Date(2026, 11, 30, 15, 30, 0).getTime();
    const yesterday = new Date(2026, 11, 29, 23, 59, 0).getTime();
    const morning = new Date(2026, 11, 30, 9, 0, 0).getTime();
    const noon = new Date(2026, 11, 30, 12, 0, 0).getTime();
    const summary = summarizeTodayAttempts([
      { ts: yesterday, key: 'b::old', bankId: 'b', category: 'C1', tags: [], outcome: 'right' },
      { ts: morning, key: 'b::q1', bankId: 'b', category: 'C1', tags: [], outcome: 'wrong' },
      { ts: noon, key: 'b::q1', bankId: 'b', category: 'C1', tags: [], outcome: 'right' },
      { ts: noon, key: 'b::q2', bankId: 'b', category: 'C1', tags: [], outcome: 'dont_know' },
    ], now);
    expect([...summary.keys()]).toEqual(['b::q1', 'b::q2']);
    expect(summary.get('b::q1')).toEqual({ count: 2, lastTs: noon, lastOutcome: 'right', hasWrong: true });
    expect(summary.get('b::q2')).toEqual({ count: 1, lastTs: noon, lastOutcome: 'dont_know', hasWrong: true });
  });
});
