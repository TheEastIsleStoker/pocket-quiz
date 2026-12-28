/**
 * Pocket Quiz V2.0 — 抽题域 / 判卷域单元测试
 *
 * 覆盖：
 * 1. 智能权重表（未做 / 错题本 / 到期 / 易错 / 已熟练）；
 * 2. Efraimidis-Spirakis 加权无放回抽样（可复现、高权重优先、不重复、边界）；
 * 3. 随机抽题（智能权重开 / 关）；
 * 4. 顺序通关（跳过已掌握 / 仅未做过 / 游标续做 / nextCursor）；
 * 5. 选项打乱守卫与打乱本身；
 * 6. 模拟考场组卷（章节占比 / 题型占比 / 去重 / 超量）；
 * 7. 选择题与证明题判定；
 * 8. 考场评分报告与章节 / 考点诊断分桶。
 *
 * 所有随机逻辑都注入确定性 rng，保证可复现。
 */

import { describe, it, expect } from 'vitest';

import rawBankJson from '../banks/高等数学综合题库.json?raw';
import { normalizeAndValidateBank } from '../src/domain/bank-normalizer';
import {
  buildExamPaper,
  canShuffleOptions,
  computeQuestionWeight,
  sampleRandomQuestions,
  sampleSequentialQuestions,
  sampleWeighted,
  shuffleQuestionOptions,
} from '../src/domain/sampler';
import {
  buildCategoryBreakdown,
  buildTagBreakdown,
  gradeExamPaper,
  judgeChoiceQuestion,
  judgeProofQuestion,
} from '../src/domain/judge';
import { createQuestionRecord, makeQuestionKey } from '../src/types';
import type {
  ChoiceQuestion,
  ProofQuestion,
  Question,
  QuestionRecord,
  StatsMap,
} from '../src/types';

/* ==========================================================================
 * 测试工具
 * ========================================================================== */

/** 固定「现在」：2026-01-15 10:00 本地时间 */
const NOW = new Date(2026, 0, 15, 10, 0, 0, 0).getTime();
const DAY = 86_400_000;

/** 线性同余伪随机数（确定性，测试可复现） */
function makeRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** 构造一道选择题 */
function makeChoice(init: Partial<ChoiceQuestion> & { id: string }): ChoiceQuestion {
  const base: ChoiceQuestion = {
    id: init.id,
    bankId: 'bank-test',
    bankTitle: '测试题库',
    orderIndex: init.orderIndex ?? 0,
    kind: 'choice',
    mode: 'single',
    originType: '选择题',
    category: '一、函数、极限与连续',
    tags: ['标签A'],
    sourceRef: '',
    stem: `题干 ${init.id}`,
    options: [
      { id: 'A', text: '选项A' },
      { id: 'B', text: '选项B' },
      { id: 'C', text: '选项C' },
      { id: 'D', text: '选项D' },
    ],
    correctOptionIds: ['A'],
    explanation: '解析',
  };
  return { ...base, ...init };
}

/** 构造一道证明题 */
function makeProof(init: Partial<ProofQuestion> & { id: string }): ProofQuestion {
  const base: ProofQuestion = {
    id: init.id,
    bankId: 'bank-test',
    bankTitle: '测试题库',
    orderIndex: init.orderIndex ?? 0,
    kind: 'proof',
    mode: 'proof',
    originType: '证明题',
    category: '六、常微分方程',
    tags: ['标签B'],
    sourceRef: '',
    stem: `证明 ${init.id}`,
    keyIdea: '关键思路',
    proofSteps: ['第一步'],
    checkPoints: ['得分点1'],
  };
  return { ...base, ...init };
}

/** 统计表 key */
function keyOf(q: Question): string {
  return makeQuestionKey(q.bankId, q.id);
}

/** 真实样本题库 */
const realBank = normalizeAndValidateBank(
  JSON.parse(rawBankJson) as unknown,
  'banks/高等数学综合题库.json',
  'catalog',
);
const realQuestions: Question[] = realBank.questions;

/* ==========================================================================
 * 1. 智能权重
 * ========================================================================== */

describe('computeQuestionWeight — 权重表', () => {
  it('没有记录 → 4.5（未做过）', () => {
    expect(computeQuestionWeight(undefined, NOW)).toBe(4.5);
  });

  it('attempts === 0 → 4.5（未做过）', () => {
    expect(computeQuestionWeight(createQuestionRecord(), NOW)).toBe(4.5);
  });

  it('错题本 → 6.0（最高优先）', () => {
    const rec = createQuestionRecord({
      attempts: 3,
      inWrongBook: true,
      wrongStreak: 2,
      nextReviewAt: NOW + 10 * DAY,
    });
    expect(computeQuestionWeight(rec, NOW)).toBe(6.0);
  });

  it('到期待复习 → 6.0', () => {
    const rec = createQuestionRecord({
      attempts: 3,
      rightCount: 3,
      rightStreak: 3,
      nextReviewAt: NOW - 1000,
    });
    expect(computeQuestionWeight(rec, NOW)).toBe(6.0);
  });

  it('易错（wrongStreak = 1）→ 4.0', () => {
    const rec = createQuestionRecord({
      attempts: 2,
      wrongStreak: 1,
      nextReviewAt: NOW + 10 * DAY,
    });
    expect(computeQuestionWeight(rec, NOW)).toBe(4.0);
  });

  it('已熟练 → 1.0', () => {
    const rec = createQuestionRecord({
      attempts: 6,
      rightCount: 6,
      rightStreak: 6,
      wrongStreak: 0,
      nextReviewAt: NOW + 10 * DAY,
    });
    expect(computeQuestionWeight(rec, NOW)).toBe(1.0);
  });

  it('错题本优先于未做过（attempts = 0 但在错题本中）→ 6.0', () => {
    const rec = createQuestionRecord({ attempts: 0, inWrongBook: true });
    expect(computeQuestionWeight(rec, NOW)).toBe(6.0);
  });
});

/* ==========================================================================
 * 2. 加权无放回抽样
 * ========================================================================== */

describe('sampleWeighted — Efraimidis-Spirakis', () => {
  it('注入同样的 rng 结果可复现', () => {
    const items = ['a', 'b', 'c', 'd', 'e', 'f'];
    const w = (x: string): number => (x === 'c' ? 6 : 1);
    const r1 = sampleWeighted(items, w, 3, makeRng(42));
    const r2 = sampleWeighted(items, w, 3, makeRng(42));
    expect(r1).toEqual(r2);
    expect(r1).toHaveLength(3);
  });

  it('高权重元素被优先抽中（1 高 + 9 低，count = 1）', () => {
    const items = Array.from({ length: 10 }, (_, i) => i);
    const weightOf = (i: number): number => (i === 0 ? 6 : 1);
    let hits = 0;
    const trials = 3000;
    for (let t = 0; t < trials; t++) {
      const picked = sampleWeighted(items, weightOf, 1, makeRng(t + 1));
      if (picked[0] === 0) hits += 1;
    }
    const rate = hits / trials;
    // 理论命中率 6 / (6 + 9) ≈ 0.4
    expect(rate).toBeGreaterThan(0.25);
    expect(rate).toBeLessThan(0.6);
  });

  it('不会重复抽中同一元素', () => {
    const items = Array.from({ length: 10 }, (_, i) => i);
    const picked = sampleWeighted(items, () => 1, 5, makeRng(7));
    expect(picked).toHaveLength(5);
    expect(new Set(picked).size).toBe(5);
  });

  it('count 超过可用数量 → 返回全部可用元素', () => {
    const items = [1, 2, 3];
    const picked = sampleWeighted(items, () => 2, 10, makeRng(3));
    expect(picked).toHaveLength(3);
    expect(new Set(picked).size).toBe(3);
  });

  it('count <= 0 → 返回空数组', () => {
    expect(sampleWeighted([1, 2, 3], () => 1, 0, makeRng(1))).toEqual([]);
    expect(sampleWeighted([1, 2, 3], () => 1, -5, makeRng(1))).toEqual([]);
  });

  it('权重 <= 0 的元素视为不可抽', () => {
    const items = [1, 2, 3, 4];
    const picked = sampleWeighted(items, (i) => (i === 1 ? 0 : 1), 3, makeRng(5));
    expect(picked).not.toContain(1);
    expect(picked).toHaveLength(3);
  });

  it('空数组 → 空结果', () => {
    expect(sampleWeighted([], () => 1, 3, makeRng(1))).toEqual([]);
  });

  it('返回顺序按 score 降序（高权重题排在前面）', () => {
    // 固定 rng = 0.5：权重 6 的 score = 0.5^(1/6) ≈ 0.89，权重 1 的 score = 0.5
    const picked = sampleWeighted(['low', 'high'], (x) => (x === 'high' ? 6 : 1), 2, () => 0.5);
    expect(picked).toEqual(['high', 'low']);
  });

  it('抽中多个时高权重题排在更前面（统计意义上）', () => {
    const items = Array.from({ length: 20 }, (_, i) => i);
    const weightOf = (i: number): number => (i < 5 ? 6 : 1);
    let firstIsHigh = 0;
    const trials = 600;
    for (let t = 0; t < trials; t++) {
      const picked = sampleWeighted(items, weightOf, 3, makeRng(t + 1));
      if (picked[0] < 5) firstIsHigh += 1;
    }
    // 首位是高分组的理论概率为 5*6 / (5*6 + 15*1) ≈ 0.67
    expect(firstIsHigh / trials).toBeGreaterThan(0.55);
  });
});

/* ==========================================================================
 * 3. 随机抽题
 * ========================================================================== */

describe('sampleRandomQuestions — 随机抽题入口', () => {
  const questions: Question[] = Array.from({ length: 10 }, (_, i) =>
    makeChoice({ id: `Q${i}`, orderIndex: i }),
  );

  it('智能权重开启：返回题量正确且不重复', () => {
    const picked = sampleRandomQuestions(questions, {}, 4, {
      nowMs: NOW,
      rng: makeRng(21),
    });
    expect(picked).toHaveLength(4);
    expect(new Set(picked.map((q) => q.id)).size).toBe(4);
  });

  it('智能权重关闭：返回题量正确且不重复', () => {
    const picked = sampleRandomQuestions(questions, {}, 4, {
      smartWeight: false,
      nowMs: NOW,
      rng: makeRng(21),
    });
    expect(picked).toHaveLength(4);
    expect(new Set(picked.map((q) => q.id)).size).toBe(4);
  });

  it('count 超过题数 → 返回全部', () => {
    const smart = sampleRandomQuestions(questions, {}, 99, { nowMs: NOW, rng: makeRng(1) });
    const plain = sampleRandomQuestions(questions, {}, 99, {
      smartWeight: false,
      nowMs: NOW,
      rng: makeRng(1),
    });
    expect(smart).toHaveLength(10);
    expect(plain).toHaveLength(10);
  });

  it('count <= 0 → 空数组', () => {
    expect(sampleRandomQuestions(questions, {}, 0, { nowMs: NOW })).toEqual([]);
  });

  it('智能权重会读取 stats（错题本题被优先抽中）', () => {
    const target = questions[0];
    const others = questions.slice(1);
    const stats: StatsMap = {};
    // 其余题都已熟练（权重 1），目标题在错题本（权重 6）
    for (const q of others) {
      stats[keyOf(q)] = createQuestionRecord({
        attempts: 6,
        rightCount: 6,
        rightStreak: 6,
        nextReviewAt: NOW + 10 * DAY,
      });
    }
    stats[keyOf(target)] = createQuestionRecord({
      attempts: 3,
      inWrongBook: true,
      wrongStreak: 2,
      nextReviewAt: NOW + 10 * DAY,
    });

    let hits = 0;
    const trials = 2000;
    for (let t = 0; t < trials; t++) {
      const picked = sampleRandomQuestions(questions, stats, 1, {
        nowMs: NOW,
        rng: makeRng(t + 1),
      });
      if (picked[0]?.id === target.id) hits += 1;
    }
    const rate = hits / trials;
    // 理论命中率 6 / (6 + 9) ≈ 0.4
    expect(rate).toBeGreaterThan(0.25);
    expect(rate).toBeLessThan(0.6);
  });

  it('真实题库：抽题结果不重复且数量正确', () => {
    const picked = sampleRandomQuestions(realQuestions, {}, 20, {
      nowMs: NOW,
      rng: makeRng(9),
    });
    expect(picked).toHaveLength(20);
    expect(new Set(picked.map((q) => q.id)).size).toBe(20);
  });
});

/* ==========================================================================
 * 4. 顺序通关
 * ========================================================================== */

describe('sampleSequentialQuestions — 顺序通关', () => {
  const questions: Question[] = Array.from({ length: 5 }, (_, i) =>
    makeChoice({ id: `Q${i}`, orderIndex: i }),
  );

  const stats: StatsMap = {
    [keyOf(questions[0])]: createQuestionRecord({
      attempts: 6,
      rightCount: 6,
      rightStreak: 6,
      nextReviewAt: NOW + 10 * DAY,
    }),
    [keyOf(questions[1])]: createQuestionRecord({
      attempts: 2,
      rightCount: 1,
      rightStreak: 1,
      nextReviewAt: NOW + 10 * DAY,
    }),
  };

  it('默认按 orderIndex 升序返回', () => {
    const res = sampleSequentialQuestions(questions, stats, { nowMs: NOW });
    expect(res.questions.map((q) => q.orderIndex)).toEqual([0, 1, 2, 3, 4]);
    expect(res.nextCursor).toBe(5);
  });

  it('skipMastered 跳过已掌握的题', () => {
    const res = sampleSequentialQuestions(questions, stats, {
      skipMastered: true,
      nowMs: NOW,
    });
    expect(res.questions.map((q) => q.id)).toEqual(['Q1', 'Q2', 'Q3', 'Q4']);
    expect(res.nextCursor).toBe(5);
  });

  it('onlyUnseen 只保留从未做过的题', () => {
    const res = sampleSequentialQuestions(questions, stats, {
      onlyUnseen: true,
      nowMs: NOW,
    });
    expect(res.questions.map((q) => q.id)).toEqual(['Q2', 'Q3', 'Q4']);
    expect(res.nextCursor).toBe(5);
  });

  it('skipMastered + onlyUnseen 同时生效', () => {
    const res = sampleSequentialQuestions(questions, stats, {
      skipMastered: true,
      onlyUnseen: true,
      nowMs: NOW,
    });
    expect(res.questions.map((q) => q.id)).toEqual(['Q2', 'Q3', 'Q4']);
  });

  it('cursor 从指定位置续做', () => {
    const res = sampleSequentialQuestions(questions, stats, { cursor: 3, nowMs: NOW });
    expect(res.questions.map((q) => q.orderIndex)).toEqual([3, 4]);
    expect(res.nextCursor).toBe(5);
  });

  it('nextCursor = 最后一道返回题的 orderIndex + 1', () => {
    const res = sampleSequentialQuestions(questions, stats, { cursor: 1, limit: 2, nowMs: NOW });
    expect(res.questions.map((q) => q.orderIndex)).toEqual([1, 2]);
    expect(res.nextCursor).toBe(3);
  });

  it('空结果时 nextCursor 等于传入的 cursor', () => {
    const res = sampleSequentialQuestions(questions, stats, { cursor: 10, nowMs: NOW });
    expect(res.questions).toEqual([]);
    expect(res.nextCursor).toBe(10);
  });

  it('limit 限制返回题量', () => {
    const res = sampleSequentialQuestions(questions, stats, { limit: 2, nowMs: NOW });
    expect(res.questions).toHaveLength(2);
    expect(res.nextCursor).toBe(2);
  });

  it('输入未排序时按 orderIndex 自行排序', () => {
    const shuffled = [questions[3], questions[0], questions[4], questions[1], questions[2]];
    const res = sampleSequentialQuestions(shuffled, {}, { nowMs: NOW });
    expect(res.questions.map((q) => q.orderIndex)).toEqual([0, 1, 2, 3, 4]);
  });
});

/* ==========================================================================
 * 5. 选项打乱
 * ========================================================================== */

describe('canShuffleOptions — 打乱守卫', () => {
  it('普通 4 选项选择题 → true', () => {
    expect(canShuffleOptions(makeChoice({ id: 'Q1' }))).toBe(true);
  });

  it('证明题 → false', () => {
    expect(canShuffleOptions(makeProof({ id: 'P1' }))).toBe(false);
  });

  it('只有 2 个选项 → false', () => {
    const q = makeChoice({
      id: 'Q2',
      options: [
        { id: 'A', text: '对' },
        { id: 'B', text: '错' },
      ],
    });
    expect(canShuffleOptions(q)).toBe(false);
  });

  it('判断题 → false', () => {
    const q = makeChoice({ id: 'Q3', originType: '判断题' });
    expect(canShuffleOptions(q)).toBe(false);
  });

  it('选项含「以上」「上述」「均不」「全选」→ false', () => {
    for (const text of ['以上都正确', '上述结论成立', '以上均不正确', '全选']) {
      const q = makeChoice({
        id: 'Q4',
        options: [
          { id: 'A', text: '甲' },
          { id: 'B', text },
          { id: 'C', text: '丙' },
          { id: 'D', text: '丁' },
        ],
      });
      expect(canShuffleOptions(q)).toBe(false);
    }
  });
});

describe('shuffleQuestionOptions — 打乱选项', () => {
  it('不修改入参（返回新数组与新对象）', () => {
    const q = makeChoice({ id: 'Q1' });
    const before = q.options.map((o) => o.id);
    const result = shuffleQuestionOptions(q, makeRng(3));
    expect(q.options.map((o) => o.id)).toEqual(before);
    expect(result).not.toBe(q.options);
    expect(result[0]).not.toBe(q.options[0]);
    expect(result.map((o) => o.id).sort()).toEqual(before.slice().sort());
  });

  it('守卫命中时保持原序', () => {
    const q = makeChoice({
      id: 'Q2',
      options: [
        { id: 'A', text: '对' },
        { id: 'B', text: '错' },
      ],
    });
    const result = shuffleQuestionOptions(q, makeRng(9));
    expect(result.map((o) => o.id)).toEqual(['A', 'B']);
  });

  it('可注入 rng 得到确定结果', () => {
    const q = makeChoice({ id: 'Q3' });
    const result = shuffleQuestionOptions(q, () => 0);
    // Fisher-Yates 每次都把第 i 个与第 0 个交换
    expect(result.map((o) => o.id)).toEqual(['B', 'C', 'D', 'A']);
    const again = shuffleQuestionOptions(q, () => 0);
    expect(result.map((o) => o.id)).toEqual(again.map((o) => o.id));
  });

  it('保留原始选项 id 与文本', () => {
    const q = makeChoice({ id: 'Q4' });
    const result = shuffleQuestionOptions(q, makeRng(17));
    for (const opt of result) {
      const origin = q.options.find((o) => o.id === opt.id);
      expect(origin).toBeDefined();
      expect(opt.text).toBe(origin?.text);
    }
  });
});

/* ==========================================================================
 * 6. 模拟考场组卷
 * ========================================================================== */

describe('buildExamPaper — 模拟考场组卷', () => {
  /** 构造某个章节的题目池 */
  function categoryPool(category: string, count: number, prefix: string): Question[] {
    return Array.from({ length: count }, (_, i) =>
      makeChoice({ id: `${prefix}${i}`, orderIndex: i, category }),
    );
  }

  it('没给任何占比 → 纯随机抽取 total 题', () => {
    const pool = categoryPool('一、函数、极限与连续', 20, 'A');
    const paper = buildExamPaper({ pool, total: 5, rng: makeRng(2) });
    expect(paper).toHaveLength(5);
    expect(new Set(paper.map((q) => q.id)).size).toBe(5);
  });

  it('章节占比生效：6 个章节平均分配', () => {
    const categories = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'];
    const pool: Question[] = [];
    categories.forEach((c, idx) => {
      pool.push(...categoryPool(c, 10, `C${idx}_`));
    });
    const ratios: Record<string, number> = {};
    for (const c of categories) ratios[c] = 1;

    const paper = buildExamPaper({ pool, total: 12, categoryRatios: ratios, rng: makeRng(4) });
    expect(paper).toHaveLength(12);

    const counts = new Map<string, number>();
    for (const q of paper) counts.set(q.category, (counts.get(q.category) ?? 0) + 1);
    for (const c of categories) expect(counts.get(c)).toBe(2);
  });

  it('章节占比生效：非等比例权重', () => {
    const pool: Question[] = [
      ...categoryPool('A', 20, 'A_'),
      ...categoryPool('B', 20, 'B_'),
      ...categoryPool('C', 20, 'C_'),
    ];
    const paper = buildExamPaper({
      pool,
      total: 10,
      categoryRatios: { A: 0.5, B: 0.3, C: 0.2 },
      rng: makeRng(6),
    });
    expect(paper).toHaveLength(10);
    const counts = new Map<string, number>();
    for (const q of paper) counts.set(q.category, (counts.get(q.category) ?? 0) + 1);
    expect(counts.get('A')).toBe(5);
    expect(counts.get('B')).toBe(3);
    expect(counts.get('C')).toBe(2);
  });

  it('题型占比生效', () => {
    const choice = categoryPool('A', 8, 'C_');
    const proof = Array.from({ length: 2 }, (_, i) =>
      makeProof({ id: `P${i}`, orderIndex: i, category: 'A' }),
    );
    const paper = buildExamPaper({
      pool: [...choice, ...proof],
      total: 10,
      typeRatios: { choice: 0.8, proof: 0.2 },
      rng: makeRng(8),
    });
    expect(paper).toHaveLength(10);
    expect(paper.filter((q) => q.kind === 'choice')).toHaveLength(8);
    expect(paper.filter((q) => q.kind === 'proof')).toHaveLength(2);
  });

  it('章节占比 + 题型占比同时生效', () => {
    const pool: Question[] = [];
    for (const c of ['A', 'B', 'C']) {
      pool.push(...categoryPool(c, 10, `${c}_C_`));
      pool.push(
        ...Array.from({ length: 5 }, (_, i) =>
          makeProof({ id: `${c}_P_${i}`, orderIndex: 100 + i, category: c }),
        ),
      );
    }
    const paper = buildExamPaper({
      pool,
      total: 10,
      categoryRatios: { A: 0.5, B: 0.3, C: 0.2 },
      typeRatios: { choice: 0.8, proof: 0.2 },
      rng: makeRng(12),
    });
    expect(paper).toHaveLength(10);

    const byCategory = new Map<string, number>();
    for (const q of paper) byCategory.set(q.category, (byCategory.get(q.category) ?? 0) + 1);
    expect(byCategory.get('A')).toBe(5);
    expect(byCategory.get('B')).toBe(3);
    expect(byCategory.get('C')).toBe(2);

    expect(paper.filter((q) => q.kind === 'choice')).toHaveLength(8);
    expect(paper.filter((q) => q.kind === 'proof')).toHaveLength(2);
  });

  it('total > pool.length → 返回全部', () => {
    const pool = categoryPool('A', 7, 'A_');
    const paper = buildExamPaper({ pool, total: 100, rng: makeRng(10) });
    expect(paper).toHaveLength(7);
  });

  it('total > pool.length 且给了占比 → 仍返回全部', () => {
    const pool = categoryPool('A', 5, 'A_');
    const paper = buildExamPaper({
      pool,
      total: 100,
      categoryRatios: { A: 0.6, B: 0.4 },
      rng: makeRng(10),
    });
    expect(paper).toHaveLength(5);
    expect(new Set(paper.map((q) => q.id)).size).toBe(5);
  });

  it('占比里出现题池中不存在的章节 → 名额由剩余题补齐', () => {
    const pool = categoryPool('A', 8, 'A_');
    const paper = buildExamPaper({
      pool,
      total: 6,
      categoryRatios: { A: 0.5, '不存在的章节': 0.5 },
      rng: makeRng(17),
    });
    expect(paper).toHaveLength(6);
    expect(new Set(paper.map((q) => q.id)).size).toBe(6);
  });

  it('题目去重', () => {
    const q = makeChoice({ id: 'DUP', orderIndex: 0 });
    const pool: Question[] = [q, q, q];
    const paper = buildExamPaper({ pool, total: 10, rng: makeRng(11) });
    expect(paper).toHaveLength(1);
    expect(paper[0].id).toBe('DUP');
  });

  it('配额不足时用剩余候选题补齐，总数仍等于 total', () => {
    const pool: Question[] = [
      ...categoryPool('A', 3, 'A_'),
      ...categoryPool('B', 3, 'B_'),
      ...categoryPool('C', 3, 'C_'),
    ];
    const paper = buildExamPaper({
      pool,
      total: 8,
      categoryRatios: { A: 0.5, B: 0.3, C: 0.2 },
      rng: makeRng(13),
    });
    expect(paper).toHaveLength(8);
    expect(new Set(paper.map((q) => q.id)).size).toBe(8);
  });

  it('不修改入参', () => {
    const pool = categoryPool('A', 5, 'A_');
    const before = pool.map((q) => q.id);
    buildExamPaper({ pool, total: 3, rng: makeRng(14) });
    expect(pool.map((q) => q.id)).toEqual(before);
  });

  it('真实题库：按 6 个章节等比例组卷，总数正确', () => {
    const categories = Array.from(new Set(realQuestions.map((q) => q.category)));
    expect(categories).toHaveLength(6);
    const ratios: Record<string, number> = {};
    for (const c of categories) ratios[c] = 1;

    const paper = buildExamPaper({
      pool: realQuestions,
      total: 30,
      categoryRatios: ratios,
      rng: makeRng(15),
    });
    expect(paper).toHaveLength(30);
    const counts = new Map<string, number>();
    for (const q of paper) counts.set(q.category, (counts.get(q.category) ?? 0) + 1);
    for (const c of categories) expect(counts.get(c)).toBe(5);
  });

  it('真实题库：题型占比组卷', () => {
    const paper = buildExamPaper({
      pool: realQuestions,
      total: 20,
      typeRatios: { choice: 0.9, proof: 0.1 },
      rng: makeRng(16),
    });
    expect(paper).toHaveLength(20);
    expect(paper.filter((q) => q.kind === 'proof')).toHaveLength(2);
    expect(paper.filter((q) => q.kind === 'choice')).toHaveLength(18);
  });
});

/* ==========================================================================
 * 7. 选择题判定
 * ========================================================================== */

describe('judgeChoiceQuestion — 选择题判定', () => {
  const single = makeChoice({ id: 'S1', correctOptionIds: ['A'] });

  it('单选答对 → right', () => {
    const r = judgeChoiceQuestion(single, ['A']);
    expect(r.correct).toBe(true);
    expect(r.outcome).toBe('right');
    expect(r.missing).toEqual([]);
    expect(r.extra).toEqual([]);
  });

  it('单选答错 → wrong，missing = 正确答案，extra = 用户选错的项', () => {
    const r = judgeChoiceQuestion(single, ['C']);
    expect(r.correct).toBe(false);
    expect(r.outcome).toBe('wrong');
    expect(r.missing).toEqual(['A']);
    expect(r.extra).toEqual(['C']);
  });

  it('未选任何选项 → dont_know', () => {
    const r = judgeChoiceQuestion(single, []);
    expect(r.correct).toBe(false);
    expect(r.outcome).toBe('dont_know');
    expect(r.extra).toEqual([]);
  });

  it('多选全部选对才算对', () => {
    const multi = makeChoice({ id: 'M1', mode: 'multiple', correctOptionIds: ['A', 'C'] });
    const ok = judgeChoiceQuestion(multi, ['C', 'A']);
    expect(ok.correct).toBe(true);
    expect(ok.outcome).toBe('right');
  });

  it('多选漏选 → wrong，missing 指出漏掉的正确项', () => {
    const multi = makeChoice({ id: 'M2', mode: 'multiple', correctOptionIds: ['A', 'C'] });
    const r = judgeChoiceQuestion(multi, ['A']);
    expect(r.correct).toBe(false);
    expect(r.outcome).toBe('wrong');
    expect(r.missing).toEqual(['C']);
    expect(r.extra).toEqual([]);
  });

  it('多选错选 → wrong，extra 指出多选的错误项', () => {
    const multi = makeChoice({ id: 'M3', mode: 'multiple', correctOptionIds: ['A', 'C'] });
    const r = judgeChoiceQuestion(multi, ['A', 'B', 'C']);
    expect(r.correct).toBe(false);
    expect(r.outcome).toBe('wrong');
    expect(r.missing).toEqual([]);
    expect(r.extra).toEqual(['B']);
  });

  it('非法选项 id 被忽略（不算错选）', () => {
    const r = judgeChoiceQuestion(single, ['A', 'Z', 'ZZZ']);
    expect(r.correct).toBe(true);
    expect(r.outcome).toBe('right');
    expect(r.extra).toEqual([]);
  });

  it('只选了非法 id → 等同未作答', () => {
    const r = judgeChoiceQuestion(single, ['ZZZ']);
    expect(r.correct).toBe(false);
    expect(r.outcome).toBe('dont_know');
  });

  it('选项 id 大小写不敏感，返回题库原始 id', () => {
    const r = judgeChoiceQuestion(single, ['a']);
    expect(r.correct).toBe(true);
    expect(r.outcome).toBe('right');
    expect(r.missing).toEqual([]);

    const wrong = judgeChoiceQuestion(single, ['b']);
    expect(wrong.correct).toBe(false);
    expect(wrong.missing).toEqual(['A']);
    expect(wrong.extra).toEqual(['B']);
  });

  it('真实题库：选中正确答案即判对', () => {
    const q = realQuestions.find(
      (item): item is ChoiceQuestion => item.kind === 'choice' && item.correctOptionIds.length === 1,
    );
    expect(q).toBeDefined();
    if (!q) return;
    const r = judgeChoiceQuestion(q, [q.correctOptionIds[0]]);
    expect(r.correct).toBe(true);
    expect(r.outcome).toBe('right');
  });
});

/* ==========================================================================
 * 8. 证明题判定
 * ========================================================================== */

describe('judgeProofQuestion — 证明题自评', () => {
  const proof = makeProof({ id: 'P1' });

  it('自评为对 → right', () => {
    const r = judgeProofQuestion(proof, true);
    expect(r.correct).toBe(true);
    expect(r.outcome).toBe('right');
    expect(r.missing).toEqual([]);
    expect(r.extra).toEqual([]);
  });

  it('自评为错 → wrong', () => {
    const r = judgeProofQuestion(proof, false);
    expect(r.correct).toBe(false);
    expect(r.outcome).toBe('wrong');
    expect(r.missing).toEqual([]);
    expect(r.extra).toEqual([]);
  });
});

/* ==========================================================================
 * 9. 考场评分与诊断分桶
 * ========================================================================== */

describe('gradeExamPaper — 考场批量评分', () => {
  const q1 = makeChoice({ id: 'E1', category: 'catA', tags: ['t1', 't2'], correctOptionIds: ['A'] });
  const q2 = makeChoice({ id: 'E2', category: 'catA', tags: ['t1'], correctOptionIds: ['A'] });
  const q3 = makeChoice({ id: 'E3', category: 'catB', tags: ['t2'], correctOptionIds: ['A'] });
  const q4 = makeProof({ id: 'E4', category: 'catB', tags: ['t3'] });
  const q5 = makeProof({ id: 'E5', category: 'catC', tags: ['t3'] });
  const q6 = makeChoice({ id: 'E6', category: 'catC', tags: ['t4'] });

  const items = [
    { question: q1, selectedOrigIds: ['A'], status: 'right' as const },
    { question: q2, selectedOrigIds: ['B'], status: 'wrong' as const },
    { question: q3, selectedOrigIds: [], status: 'unanswered' as const },
    { question: q4, selectedOrigIds: [], status: 'right' as const },
    { question: q5, selectedOrigIds: [], status: 'dont_know' as const },
    { question: q6, selectedOrigIds: [], status: 'verifying' as const },
  ];

  it('total / correct / wrong / skipped 口径正确', () => {
    const report = gradeExamPaper(items, 180);
    expect(report.total).toBe(6);
    expect(report.correct).toBe(2);
    expect(report.wrong).toBe(2);
    expect(report.skipped).toBe(2);
  });

  it('accuracy = correct / total，score 为百分制', () => {
    const report = gradeExamPaper(items, 180);
    expect(report.accuracy).toBeCloseTo(2 / 6, 10);
    expect(report.score).toBe(33);
  });

  it('durationSeconds 原样写入，负数归 0', () => {
    expect(gradeExamPaper(items, 180).durationSeconds).toBe(180);
    expect(gradeExamPaper(items, -5).durationSeconds).toBe(0);
  });

  it('空卷：total 0 → accuracy 0、score 0', () => {
    const report = gradeExamPaper([], 60);
    expect(report.total).toBe(0);
    expect(report.correct).toBe(0);
    expect(report.wrong).toBe(0);
    expect(report.skipped).toBe(0);
    expect(report.accuracy).toBe(0);
    expect(report.score).toBe(0);
  });

  it('报告内含章节与考点诊断', () => {
    const report = gradeExamPaper(items, 180);
    expect(report.byCategory.length).toBe(3);
    expect(report.byTag.length).toBe(4);
  });
});

describe('buildCategoryBreakdown — 章节诊断', () => {
  const items = [
    {
      question: makeChoice({ id: 'B1', category: 'catA', tags: ['t1'], correctOptionIds: ['A'] }),
      selectedOrigIds: ['A'],
      status: 'right' as const,
    },
    {
      question: makeChoice({ id: 'B2', category: 'catA', tags: ['t1'], correctOptionIds: ['A'] }),
      selectedOrigIds: ['B'],
      status: 'wrong' as const,
    },
    {
      question: makeChoice({ id: 'B3', category: 'catB', tags: ['t2'], correctOptionIds: ['A'] }),
      selectedOrigIds: ['B'],
      status: 'wrong' as const,
    },
    {
      question: makeChoice({ id: 'B4', category: 'catB', tags: ['t2'], correctOptionIds: ['A'] }),
      selectedOrigIds: [],
      status: 'unanswered' as const,
    },
    {
      question: makeChoice({ id: 'B5', category: 'catC', tags: ['t3'], correctOptionIds: ['A'] }),
      selectedOrigIds: ['A'],
      status: 'right' as const,
    },
  ];

  it('按章节分组，未作答计入 total 但不计入 correct / wrong', () => {
    const buckets = buildCategoryBreakdown(items);
    const catA = buckets.find((b) => b.name === 'catA');
    const catB = buckets.find((b) => b.name === 'catB');
    const catC = buckets.find((b) => b.name === 'catC');

    expect(catA).toEqual({ name: 'catA', total: 2, correct: 1, wrong: 1, accuracy: 0.5 });
    expect(catB).toEqual({ name: 'catB', total: 2, correct: 0, wrong: 1, accuracy: 0 });
    expect(catC).toEqual({ name: 'catC', total: 1, correct: 1, wrong: 0, accuracy: 1 });
  });

  it('排序：最弱在前（accuracy 升序）', () => {
    const buckets = buildCategoryBreakdown(items);
    expect(buckets.map((b) => b.name)).toEqual(['catB', 'catA', 'catC']);
  });
});

describe('buildTagBreakdown — 考点诊断', () => {
  const items = [
    {
      question: makeChoice({ id: 'T1', tags: ['t1', 't2'], correctOptionIds: ['A'] }),
      selectedOrigIds: ['A'],
      status: 'right' as const,
    },
    {
      question: makeChoice({ id: 'T2', tags: ['t1'], correctOptionIds: ['A'] }),
      selectedOrigIds: ['B'],
      status: 'wrong' as const,
    },
    {
      question: makeChoice({ id: 'T3', tags: ['t2'], correctOptionIds: ['A'] }),
      selectedOrigIds: [],
      status: 'unanswered' as const,
    },
  ];

  it('同一题多个标签分别计入各自分桶', () => {
    const buckets = buildTagBreakdown(items);
    const t1 = buckets.find((b) => b.name === 't1');
    const t2 = buckets.find((b) => b.name === 't2');

    expect(t1).toEqual({ name: 't1', total: 2, correct: 1, wrong: 1, accuracy: 0.5 });
    expect(t2).toEqual({ name: 't2', total: 2, correct: 1, wrong: 0, accuracy: 1 });
  });

  it('排序：最弱在前（accuracy 升序）', () => {
    const buckets = buildTagBreakdown(items);
    expect(buckets.map((b) => b.name)).toEqual(['t1', 't2']);
  });
});
