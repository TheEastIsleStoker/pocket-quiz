import { describe, expect, it, vi } from 'vitest';

import { applyAttempt, getMasteryStatus, isDueForReview } from '../src/domain/spaced-repetition';
import { computeQuestionWeight, WEIGHT_MASTERED } from '../src/domain/sampler';
import { createQuestionRecord, DAY_MS, MIN_EASE_FACTOR, SHORT_REVIEW_MS } from '../src/types';
import type { AttemptResult, Question, QuestionRecord } from '../src/types';
import { AppState } from '../src/ui/state';

const NOW = 1_700_000_000_000;

/** 造一条可控的记录 */
function rec(init: Partial<QuestionRecord> = {}): QuestionRecord {
  return createQuestionRecord(init);
}

describe('手动掌握与收藏', () => {
  it.each([0, 2])('手动掌握覆盖未做和到期状态（已做 %i 次）', attempts => {
    const record = rec({ attempts, manualMastered: true, nextReviewAt: NOW - 1 });
    expect(getMasteryStatus(record, NOW)).toBe('mastered');
    expect(isDueForReview(record, NOW)).toBe(false);
    expect(computeQuestionWeight(record, NOW)).toBe(WEIGHT_MASTERED);
  });

  it.each([
    { status: 'shaky', wrongStreak: 1, rightStreak: 0, nextReviewAt: NOW + DAY_MS },
    { status: 'due', wrongStreak: 0, rightStreak: 3, nextReviewAt: NOW - 1 },
  ])('取消手动掌握后恢复 $status 题的复习计划和连续错误次数', ({ status, wrongStreak, rightStreak, nextReviewAt }) => {
    const app = new AppState(vi.fn(), vi.fn(), { localStorage: null, indexedDB: null });
    const q: Question = { id: 'q1', bankId: 'bank', bankTitle: '数学', orderIndex: 0, kind: 'choice', mode: 'single',
      originType: '选择题', category: 'c', tags: [], sourceRef: '', stem: '1 + 1 = ?',
      options: [{ id: 'A', text: '2' }, { id: 'B', text: '3' }], correctOptionIds: ['A'], explanation: '' };
    const key = 'bank::q1';
    app.stats[key] = rec({ attempts: 3, rightCount: rightStreak, wrongStreak, rightStreak, nextReviewAt });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      expect(app.toggleMastered(q)).toBe(true);
      expect(isDueForReview(app.stats[key], nextReviewAt)).toBe(false);
      expect(app.toggleMastered(q)).toBe(false);
      expect(app.stats[key]).toMatchObject({ nextReviewAt, wrongStreak });
      expect(getMasteryStatus(app.stats[key], NOW)).toBe(status);
      expect(isDueForReview(app.stats[key], nextReviewAt)).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['wrong', 'dont_know'] as const)('%s 取消手动掌握，入本和毕业均保留收藏', outcome => {
    const favorite = { isFavorite: true, favoritedAt: NOW - 100 };
    const before = rec({ ...favorite, manualMastered: true });
    const first = applyAttempt(before, outcome, NOW).record;
    expect(first).toMatchObject({ ...favorite, manualMastered: false });
    const added = applyAttempt(first, outcome, NOW + 1);
    expect(added.autoAddedThisTurn).toBe(true);
    expect(added.record).toMatchObject(favorite);
    const right = applyAttempt(added.record, 'right', NOW + 2).record;
    const graduated = applyAttempt(right, 'right', NOW + 3);
    expect(graduated.graduatedThisTurn).toBe(true);
    expect(graduated.record).toMatchObject(favorite);
  });
});

describe('applyAttempt — 通用行为', () => {
  it('不修改入参，返回新对象，并保留修改前的深拷贝快照', () => {
    const before = rec({ attempts: 1, rightCount: 1, intervalDays: 3, easeFactor: 2.5 });
    const snapshot = { ...before };
    const res = applyAttempt(before, 'right', NOW);

    expect(res.record).not.toBe(before);
    expect(res.previous).not.toBe(before);
    expect(before).toEqual(snapshot); // 入参未被就地修改
    expect(res.previous).toEqual(snapshot); // 快照 == 修改前状态
    expect(res.record.attempts).toBe(2);
    expect(res.record.rightCount).toBe(2);
    expect(res.record.lastPracticedAt).toBe(NOW);
    expect(res.previous.attempts).toBe(1);
    expect(res.previous.lastPracticedAt).toBe(0);
  });

  it('快照与新记录互相独立（撤销语义）', () => {
    const before = rec({ wrongStreak: 1 });
    const res: AttemptResult = applyAttempt(before, 'right', NOW);
    res.record.wrongStreak = 99;
    expect(res.previous.wrongStreak).toBe(1);
    expect(before.wrongStreak).toBe(1);
  });
});

describe('applyAttempt — 答对时的易错衰减', () => {
  it('答对一次清掉 1 次错误预警：wrongStreak 1 → 0', () => {
    const before = rec({ attempts: 1, wrongStreak: 1, inWrongBook: false, totalWrong: 1 });
    const res = applyAttempt(before, 'right', NOW);

    expect(res.record.wrongStreak).toBe(0);
    expect(res.record.rightStreak).toBe(1);
    expect(res.record.rightCount).toBe(1);
    expect(res.record.totalWrong).toBe(1); // 错误总数不被抹掉
  });

  it('在错题本中答对不衰减 wrongStreak（只走毕业逻辑）', () => {
    const before = rec({ attempts: 3, wrongStreak: 2, inWrongBook: true, wbRightStreak: 1 });
    const res = applyAttempt(before, 'right', NOW);

    // 连续答对第 2 次 → 毕业
    expect(res.graduatedThisTurn).toBe(true);
    expect(res.record.inWrongBook).toBe(false);
    expect(res.record.wrongStreak).toBe(0);
  });

  it('答对时 rightStreak 累加', () => {
    let r = rec({ attempts: 2, rightStreak: 1, rightCount: 2 });
    r = applyAttempt(r, 'right', NOW).record;
    expect(r.rightStreak).toBe(2);
    expect(r.rightCount).toBe(3);
  });
});

describe('applyAttempt — 错题本自动入本', () => {
  it('连错 2 次自动进错题本，autoAddedThisTurn = true', () => {
    const r0 = rec();
    const r1 = applyAttempt(r0, 'wrong', NOW).record;
    expect(r1.wrongStreak).toBe(1);
    expect(r1.inWrongBook).toBe(false);
    expect(r1.totalWrong).toBe(1);
    expect(r1.rightStreak).toBe(0);

    const res2 = applyAttempt(r1, 'wrong', NOW + 1000);
    expect(res2.autoAddedThisTurn).toBe(true);
    expect(res2.record.inWrongBook).toBe(true);
    expect(res2.record.wrongReason).toBe('auto');
    expect(res2.record.addedAt).toBe(NOW + 1000);
    expect(res2.record.wrongStreak).toBe(2);
    expect(res2.record.totalWrong).toBe(2);
    expect(res2.graduatedThisTurn).toBe(false);
  });

  it('第三次答错不重复触发 autoAddedThisTurn，且保持 inWrongBook 与 wrongReason', () => {
    let r = rec();
    r = applyAttempt(r, 'wrong', NOW).record;
    r = applyAttempt(r, 'wrong', NOW).record;
    expect(r.inWrongBook).toBe(true);

    const res3 = applyAttempt(r, 'wrong', NOW);
    expect(res3.autoAddedThisTurn).toBe(false);
    expect(res3.record.inWrongBook).toBe(true);
    expect(res3.record.wrongReason).toBe('auto');
    expect(res3.record.wrongStreak).toBe(3); // 继续累加
    expect(res3.record.totalWrong).toBe(3);
    expect(res3.record.graduatedCount).toBe(0);
  });

  it("dont_know 与 wrong 同等处理（自动入本）", () => {
    const r0 = rec();
    const r1 = applyAttempt(r0, 'dont_know', NOW).record;
    expect(r1.wrongStreak).toBe(1);
    expect(r1.totalWrong).toBe(1);

    const res2 = applyAttempt(r1, 'dont_know', NOW);
    expect(res2.autoAddedThisTurn).toBe(true);
    expect(res2.record.inWrongBook).toBe(true);
    expect(res2.record.rightStreak).toBe(0);
  });
});

describe('applyAttempt — 错题本毕业', () => {
  it('只答对 1 次不毕业', () => {
    const before = rec({ attempts: 3, inWrongBook: true, wrongReason: 'auto', wbRightStreak: 0 });
    const res = applyAttempt(before, 'right', NOW);

    expect(res.graduatedThisTurn).toBe(false);
    expect(res.record.inWrongBook).toBe(true);
    expect(res.record.wbRightStreak).toBe(1);
    expect(res.record.graduatedCount).toBe(0);
    expect(res.record.wrongReason).toBe('auto');
  });

  it('在错题本里连续答对 2 次毕业', () => {
    const before = rec({ attempts: 3, inWrongBook: true, wrongReason: 'auto', wbRightStreak: 1 });
    const res = applyAttempt(before, 'right', NOW);

    expect(res.graduatedThisTurn).toBe(true);
    expect(res.record.inWrongBook).toBe(false);
    expect(res.record.wrongStreak).toBe(0);
    expect(res.record.wbRightStreak).toBe(0);
    expect(res.record.wrongReason).toBe('');
    expect(res.record.graduatedCount).toBe(1);
    // 毕业后仍完成本次作答的常规计数与排期
    expect(res.record.rightStreak).toBe(1);
    expect(res.record.rightCount).toBe(1);
    expect(res.record.attempts).toBe(4);
  });

  it('毕业不会丢失 graduatedCount 的累加', () => {
    const before = rec({
      attempts: 9,
      inWrongBook: true,
      wrongReason: 'auto',
      wbRightStreak: 1,
      graduatedCount: 2,
    });
    const res = applyAttempt(before, 'right', NOW);
    expect(res.record.graduatedCount).toBe(3);
  });

  it('答错会打断毕业连击（wbRightStreak 归零）', () => {
    const before = rec({ attempts: 3, inWrongBook: true, wrongReason: 'auto', wbRightStreak: 1 });
    const res = applyAttempt(before, 'wrong', NOW);

    expect(res.graduatedThisTurn).toBe(false);
    expect(res.record.wbRightStreak).toBe(0);
    expect(res.record.inWrongBook).toBe(true);
    expect(res.record.wrongReason).toBe('auto');
  });
});

describe('applyAttempt — SM-2 排期', () => {
  it('间隔序列：1 → 6 → 6*ease，且封顶 180 天', () => {
    let r = rec();
    r = applyAttempt(r, 'right', NOW).record;
    expect(r.intervalDays).toBe(1);
    expect(r.easeFactor).toBe(2.58);
    expect(r.nextReviewAt).toBe(NOW + 1 * DAY_MS);

    r = applyAttempt(r, 'right', NOW).record;
    expect(r.intervalDays).toBe(6);
    expect(r.easeFactor).toBe(2.66);
    expect(r.nextReviewAt).toBe(NOW + 6 * DAY_MS);

    r = applyAttempt(r, 'right', NOW).record;
    expect(r.intervalDays).toBe(16); // round(6 * 2.66)
    expect(r.easeFactor).toBe(2.74);

    r = applyAttempt(r, 'right', NOW).record;
    expect(r.intervalDays).toBe(44); // round(16 * 2.74)
    r = applyAttempt(r, 'right', NOW).record;
    expect(r.intervalDays).toBe(124); // round(44 * 2.82)
    r = applyAttempt(r, 'right', NOW).record;
    expect(r.intervalDays).toBe(180); // round(124 * 2.9) = 360 → 封顶 180
    expect(r.nextReviewAt).toBe(NOW + 180 * DAY_MS);
  });

  it('间隔封顶 180 天，easeFactor 封顶 3.0', () => {
    let r = rec();
    for (let i = 0; i < 12; i += 1) {
      r = applyAttempt(r, 'right', NOW).record;
      expect(r.intervalDays).toBeLessThanOrEqual(180);
      expect(r.easeFactor).toBeLessThanOrEqual(3);
    }
    expect(r.intervalDays).toBe(180);
    expect(r.easeFactor).toBe(3);
  });

  it('easeFactor 没有浮点尾巴', () => {
    let r = rec();
    r = applyAttempt(r, 'right', NOW).record;
    expect(r.easeFactor).toBe(2.58);
    r = applyAttempt(r, 'right', NOW).record;
    expect(r.easeFactor).toBe(2.66);
    r = applyAttempt(r, 'right', NOW).record;
    expect(r.easeFactor).toBe(2.74);
    r = applyAttempt(r, 'right', NOW).record;
    expect(r.easeFactor).toBe(2.82);
  });
});

describe('applyAttempt — 答错时的排期与难度因子下限', () => {
  it('答错后 nextReviewAt === nowMs + 12h，easeFactor 下限 1.3', () => {
    const before = rec({ attempts: 1, easeFactor: 2.5 });
    const res = applyAttempt(before, 'wrong', NOW);

    expect(res.record.nextReviewAt).toBe(NOW + SHORT_REVIEW_MS);
    expect(res.record.nextReviewAt).toBe(NOW + 12 * 3600000);
    expect(res.record.easeFactor).toBe(2.3);
    expect(res.record.intervalDays).toBe(1);
  });

  it('easeFactor 不会跌破 1.3', () => {
    let r = rec({ easeFactor: 1.4 });
    r = applyAttempt(r, 'wrong', NOW).record;
    expect(r.easeFactor).toBe(1.3);
    r = applyAttempt(r, 'wrong', NOW).record;
    expect(r.easeFactor).toBe(1.3);
    expect(r.easeFactor).toBe(MIN_EASE_FACTOR);
  });

  it('答错后 rightStreak 归零、wbRightStreak 归零', () => {
    const before = rec({ attempts: 4, rightStreak: 5, wbRightStreak: 1, inWrongBook: true });
    const res = applyAttempt(before, 'wrong', NOW);
    expect(res.record.rightStreak).toBe(0);
    expect(res.record.wbRightStreak).toBe(0);
  });
});

describe('isDueForReview', () => {
  it('从未作答永远不到期', () => {
    const r = rec({ attempts: 0, nextReviewAt: 0 });
    expect(isDueForReview(r, NOW)).toBe(false);
    expect(isDueForReview(r, NOW + 10 * DAY_MS)).toBe(false);
  });

  it('已排期且时间已过 → 到期', () => {
    const r = rec({ attempts: 1, nextReviewAt: NOW - 1 });
    expect(isDueForReview(r, NOW)).toBe(true);
  });

  it('已排期但时间未到 → 未到期', () => {
    const r = rec({ attempts: 1, nextReviewAt: NOW + 1000 });
    expect(isDueForReview(r, NOW)).toBe(false);
  });

  it('错题本中的题至少 12 小时后回炉', () => {
    const r = rec({
      attempts: 2,
      inWrongBook: true,
      lastPracticedAt: NOW - 12 * 3600000,
      nextReviewAt: NOW + 5 * DAY_MS,
    });
    expect(isDueForReview(r, NOW)).toBe(true);
  });

  it('错题本中但刚练过 → 未到期', () => {
    const r = rec({
      attempts: 2,
      inWrongBook: true,
      lastPracticedAt: NOW - 11 * 3600000,
      nextReviewAt: NOW + 5 * DAY_MS,
    });
    expect(isDueForReview(r, NOW)).toBe(false);
  });
});

describe('getMasteryStatus', () => {
  it('undefined → unseen', () => {
    expect(getMasteryStatus(undefined, NOW)).toBe('unseen');
  });

  it('attempts === 0 → unseen', () => {
    expect(getMasteryStatus(rec(), NOW)).toBe('unseen');
  });

  it('wrongbook：错题本内的题', () => {
    const r = rec({ attempts: 3, inWrongBook: true, wrongReason: 'auto' });
    expect(getMasteryStatus(r, NOW)).toBe('wrongbook');
  });

  it('due：已排期且到期（不在错题本）', () => {
    const r = rec({ attempts: 2, nextReviewAt: NOW - 1, rightStreak: 3, rightCount: 3 });
    expect(getMasteryStatus(r, NOW)).toBe('due');
  });

  it('shaky：wrongStreak >= 1 且未到期', () => {
    const r = rec({
      attempts: 2,
      wrongStreak: 1,
      nextReviewAt: NOW + DAY_MS,
      rightStreak: 3,
      rightCount: 3,
    });
    expect(getMasteryStatus(r, NOW)).toBe('shaky');
  });

  it('mastered：连续答对足够多次且不在错题本', () => {
    const r = rec({
      attempts: 5,
      rightStreak: 3,
      rightCount: 4,
      wrongStreak: 0,
      nextReviewAt: NOW + DAY_MS,
    });
    expect(getMasteryStatus(r, NOW)).toBe('mastered');
  });

  it('learning：其它情况', () => {
    const r = rec({ attempts: 1, rightStreak: 1, rightCount: 1, nextReviewAt: NOW + DAY_MS });
    expect(getMasteryStatus(r, NOW)).toBe('learning');
  });

  it('状态优先级：wrongbook > due > shaky > mastered > learning', () => {
    // 在错题本中且已到期 → 仍为 wrongbook
    const wb = rec({
      attempts: 3,
      inWrongBook: true,
      wrongStreak: 2,
      nextReviewAt: NOW - 1,
    });
    expect(getMasteryStatus(wb, NOW)).toBe('wrongbook');
  });
});
