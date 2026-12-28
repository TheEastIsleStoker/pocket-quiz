/**
 * Pocket Quiz V2.0 — 统计分析域单元测试
 *
 * 全部时间相关断言都使用固定的 nowMs，避免跨天/跨时区抖动。
 */

import { describe, it, expect } from 'vitest';
import rawBankJson from '../banks/高等数学综合题库.json?raw';
import { createQuestionRecord, makeQuestionKey, parseQuestionKey } from '../src/types';
import type {
  AttemptLogEntry,
  AttemptOutcome,
  ChoiceQuestion,
  ProofQuestion,
  Question,
  StatsMap,
} from '../src/types';
import {
  computeChapterMastery,
  computeLast14DaysActivity,
  computeStudyStreak,
  computeTodayStats,
  computeWeakestTags,
} from '../src/domain/analytics';

/* ==========================================================================
 * 样本数据
 * ========================================================================== */

interface RawOption {
  id: string;
  text: string;
}

interface RawQuestion {
  id: string;
  kind: 'choice' | 'proof';
  mode?: string;
  originType?: string;
  sourceRef?: string;
  category: string;
  tags?: string[];
  stem: string;
  options?: RawOption[];
  correctOptionIds?: string[];
  explanation?: string;
  keyIdea?: string;
  proofSteps?: string[];
  checkPoints?: string[];
}

interface RawBank {
  bankId: string;
  title: string;
  questions: RawQuestion[];
}

const rawBank = JSON.parse(rawBankJson) as unknown as RawBank;
const BANK_ID = rawBank.bankId;

/** 把真实题库样本转成完整的 Question 对象 */
const sampleQuestions: Question[] = rawBank.questions.map((q, i): Question => {
  const base = {
    id: q.id,
    bankId: BANK_ID,
    bankTitle: rawBank.title,
    orderIndex: i,
    originType: q.originType ?? '',
    sourceRef: q.sourceRef ?? '',
    category: q.category,
    tags: Array.isArray(q.tags) ? q.tags : [],
    stem: q.stem ?? '',
  };
  if (q.kind === 'proof') {
    const proof: ProofQuestion = {
      ...base,
      kind: 'proof',
      mode: 'proof',
      keyIdea: q.keyIdea ?? '',
      proofSteps: q.proofSteps ?? [],
      checkPoints: q.checkPoints ?? [],
    };
    return proof;
  }
  const choice: ChoiceQuestion = {
    ...base,
    kind: 'choice',
    mode: q.mode === 'multiple' ? 'multiple' : 'single',
    options: q.options ?? [],
    correctOptionIds: q.correctOptionIds ?? [],
    explanation: q.explanation ?? '',
  };
  return choice;
});

/** 真实样本各章节题数（用于回归） */
const SAMPLE_CATEGORY_TOTALS: Record<string, number> = {
  '一、函数、极限与连续': 94,
  '二、导数与微分': 61,
  '三、中值定理与导数应用': 47,
  '四、不定积分': 49,
  '五、定积分及其应用': 56,
  '六、常微分方程': 35,
};

/** 固定「现在」：2026-01-15 10:00 本地时间 */
const NOW = new Date(2026, 0, 15, 10, 0, 0, 0).getTime();

/** 相对今天偏移若干天后的某个时刻（本地时区） */
function dayAt(offsetDays: number, hour = 10): number {
  const d = new Date(NOW);
  d.setDate(d.getDate() + offsetDays);
  d.setHours(hour, 0, 0, 0);
  return d.getTime();
}

/** 构造一条作答流水 */
function makeLog(
  ts: number,
  outcome: AttemptOutcome,
  extra: Partial<AttemptLogEntry> = {},
): AttemptLogEntry {
  return {
    ts,
    key: makeQuestionKey('bank-x', 'q1'),
    bankId: 'bank-x',
    category: '分类',
    tags: [],
    outcome,
    ...extra,
  };
}

/** 构造一道选择题 */
function makeChoice(
  id: string,
  category: string,
  tags: string[],
  bankId = 'bank-x',
): ChoiceQuestion {
  return {
    id,
    bankId,
    bankTitle: '测试题库',
    orderIndex: 0,
    kind: 'choice',
    mode: 'single',
    originType: '测试',
    category,
    tags,
    sourceRef: '',
    stem: `题干 ${id}`,
    options: [{ id: 'A', text: '选项A' }],
    correctOptionIds: ['A'],
    explanation: '解析',
  };
}

/* ==========================================================================
 * 1. 章节掌握度
 * ========================================================================== */

describe('computeChapterMastery', () => {
  it('按 category 把真实样本分成 6 个章节，total 等于该章节题数', () => {
    const result = computeChapterMastery(sampleQuestions, {});
    expect(result).toHaveLength(6);

    const totals: Record<string, number> = {};
    for (const c of result) totals[c.category] = c.total;
    expect(totals).toEqual(SAMPLE_CATEGORY_TOTALS);

    for (const c of result) {
      expect(c.bankId).toBe(BANK_ID);
      expect(c.attempted).toBe(0);
      expect(c.correct).toBe(0);
      expect(c.wrong).toBe(0);
      expect(c.accuracy).toBe(0);
      expect(c.mastery).toBe(0);
      expect(c.wrongBookCount).toBe(0);
    }
  });

  it('scopedKey 为 bankId::category 形式（可解析回原始章节名）', () => {
    const result = computeChapterMastery(sampleQuestions, {});
    for (const c of result) {
      expect(c.scopedKey).toBe(makeQuestionKey(BANK_ID, c.category));
      expect(c.scopedKey.startsWith(`${BANK_ID}::`)).toBe(true);
      const parsed = parseQuestionKey(c.scopedKey);
      expect(parsed).not.toBeNull();
      expect(parsed?.bankId).toBe(BANK_ID);
      expect(parsed?.questionId).toBe(c.category);
    }

    // 纯 ASCII 的 bankId/category 场景下就是字面量 `bankId::category`
    const ascii = computeChapterMastery([makeChoice('q1', 'Calc', [])], {});
    expect(ascii[0].scopedKey).toBe('bank-x::Calc');
  });

  it('统计 attempted/correct/wrong/accuracy/mastery/wrongBookCount', () => {
    const stats: StatsMap = {};
    const weak = '一、函数、极限与连续';
    for (const q of sampleQuestions) {
      if (q.category === weak) {
        // 全部答错：2 次尝试全错，连续未掌握 2 次
        stats[makeQuestionKey(BANK_ID, q.id)] = createQuestionRecord({
          attempts: 2,
          rightCount: 0,
          totalWrong: 2,
          wrongStreak: 2,
          inWrongBook: true,
          wrongReason: 'auto',
        });
      } else {
        // 全部一次答对
        stats[makeQuestionKey(BANK_ID, q.id)] = createQuestionRecord({
          attempts: 1,
          rightCount: 1,
          totalWrong: 0,
          rightStreak: 1,
        });
      }
    }

    const result = computeChapterMastery(sampleQuestions, stats);
    const weakChapter = result.find((c) => c.category === weak)!;
    expect(weakChapter.total).toBe(SAMPLE_CATEGORY_TOTALS[weak]);
    expect(weakChapter.attempted).toBe(SAMPLE_CATEGORY_TOTALS[weak]);
    expect(weakChapter.correct).toBe(0);
    expect(weakChapter.wrong).toBe(SAMPLE_CATEGORY_TOTALS[weak] * 2);
    expect(weakChapter.accuracy).toBe(0);
    expect(weakChapter.mastery).toBe(0);
    expect(weakChapter.wrongBookCount).toBe(SAMPLE_CATEGORY_TOTALS[weak]);

    const strong = result.find((c) => c.category === '六、常微分方程')!;
    expect(strong.attempted).toBe(35);
    expect(strong.correct).toBe(35);
    expect(strong.wrong).toBe(0);
    expect(strong.accuracy).toBe(1);
    expect(strong.mastery).toBe(1);
    expect(strong.wrongBookCount).toBe(0);
  });

  it('最弱的章节排在最前（UI 直接取第一个做专项突破）', () => {
    const stats: StatsMap = {};
    for (const q of sampleQuestions) {
      const wrong = q.category === '六、常微分方程' ? 0 : 1;
      stats[makeQuestionKey(BANK_ID, q.id)] = createQuestionRecord({
        attempts: 2,
        rightCount: 2 - wrong,
        totalWrong: wrong,
      });
    }
    const result = computeChapterMastery(sampleQuestions, stats);
    // 六、常微分方程 100% 正确，其它章节 50% 正确 → 最弱的排在最前，六排最后
    expect(result[result.length - 1].category).toBe('六、常微分方程');
    expect(result[result.length - 1].accuracy).toBe(1);
    expect(result[0].accuracy).toBe(0.5);
    expect(result[0].attempted).toBe(47);

    // 整体按 accuracy 升序
    for (let i = 1; i < result.length; i++) {
      expect(result[i - 1].accuracy).toBeLessThanOrEqual(result[i].accuracy);
    }
  });

  it('跨题库同名章节分开统计', () => {
    const a = makeChoice('q1', '积分', [], 'bank-a');
    const b = makeChoice('q1', '积分', [], 'bank-b');
    const stats: StatsMap = {
      [makeQuestionKey('bank-a', 'q1')]: createQuestionRecord({
        attempts: 1,
        rightCount: 1,
        totalWrong: 0,
      }),
    };
    const result = computeChapterMastery([a, b], stats);
    expect(result).toHaveLength(2);
    expect(result.map((r) => r.bankId).sort()).toEqual(['bank-a', 'bank-b']);
    expect(result.every((r) => r.total === 1)).toBe(true);
    const bankA = result.find((r) => r.bankId === 'bank-a')!;
    expect(bankA.attempted).toBe(1);
    expect(bankA.accuracy).toBe(1);
    const bankB = result.find((r) => r.bankId === 'bank-b')!;
    expect(bankB.attempted).toBe(0);
  });

  it('空输入返回空数组', () => {
    expect(computeChapterMastery([], {})).toEqual([]);
  });
});

/* ==========================================================================
 * 2. 弱项考点
 * ========================================================================== */

describe('computeWeakestTags', () => {
  const questions: Question[] = [
    makeChoice('q1', '导数', ['导数', '中值定理']),
    makeChoice('q2', '导数', ['导数']),
    makeChoice('q3', '积分', ['积分']),
    makeChoice('q4', '级数', ['级数']),
  ];

  const stats: StatsMap = {
    [makeQuestionKey('bank-x', 'q1')]: createQuestionRecord({
      attempts: 4,
      rightCount: 1,
      totalWrong: 3,
    }),
    [makeQuestionKey('bank-x', 'q2')]: createQuestionRecord({
      attempts: 4,
      rightCount: 3,
      totalWrong: 1,
    }),
    [makeQuestionKey('bank-x', 'q3')]: createQuestionRecord({
      attempts: 1,
      rightCount: 0,
      totalWrong: 1,
    }),
    // q4 无记录
  };

  it('按错误率降序排序（最弱在前）', () => {
    const result = computeWeakestTags(questions, stats);
    expect(result.map((t) => t.tag)).toEqual(['积分', '中值定理', '导数']);
    for (let i = 1; i < result.length; i++) {
      expect(result[i - 1].errorRate).toBeGreaterThanOrEqual(result[i].errorRate);
    }
  });

  it('统计口径：attempts/correct/wrong/errorRate/accuracy', () => {
    const result = computeWeakestTags(questions, stats);
    const calculus = result.find((t) => t.tag === '导数')!;
    expect(calculus.attempts).toBe(8);
    expect(calculus.correct).toBe(4);
    expect(calculus.wrong).toBe(4);
    expect(calculus.errorRate).toBeCloseTo(0.5, 10);
    expect(calculus.accuracy).toBeCloseTo(0.5, 10);

    const integral = result.find((t) => t.tag === '积分')!;
    expect(integral.attempts).toBe(1);
    expect(integral.errorRate).toBe(1);
    expect(integral.accuracy).toBe(0);
  });

  it('minAttempts 过滤生效，且未作答的考点不出现', () => {
    expect(computeWeakestTags(questions, stats, 1).map((t) => t.tag)).not.toContain('级数');
    const filtered = computeWeakestTags(questions, stats, 2);
    expect(filtered.map((t) => t.tag)).toEqual(['中值定理', '导数']);
    expect(filtered.find((t) => t.tag === '积分')).toBeUndefined();
  });

  it('真实题库样本上只统计有记录的考点，且不抛错', () => {
    const stats2: StatsMap = {};
    for (const q of sampleQuestions.slice(0, 50)) {
      stats2[makeQuestionKey(BANK_ID, q.id)] = createQuestionRecord({
        attempts: 2,
        rightCount: 1,
        totalWrong: 1,
      });
    }
    const result = computeWeakestTags(sampleQuestions, stats2);
    expect(result.length).toBeGreaterThan(0);
    expect(result.every((t) => t.attempts >= 2)).toBe(true);
    expect(result.every((t) => t.errorRate >= 0 && t.errorRate <= 1)).toBe(true);
  });

  it('空输入返回空数组', () => {
    expect(computeWeakestTags([], {})).toEqual([]);
  });
});

/* ==========================================================================
 * 3. 今日统计
 * ========================================================================== */

describe('computeTodayStats', () => {
  const log: AttemptLogEntry[] = [
    makeLog(dayAt(0, 9), 'right'),
    makeLog(dayAt(0, 9), 'right'),
    makeLog(dayAt(0, 9), 'wrong'),
    makeLog(dayAt(0, 12), 'dont_know'),
    makeLog(dayAt(-1, 9), 'right'),
    makeLog(dayAt(-1, 9), 'right'),
    makeLog(dayAt(-3, 9), 'right'),
  ];

  it('只统计今天的流水，正确率口径为 right / count', () => {
    const s = computeTodayStats(log, NOW, 20);
    expect(s.date).toBe('2026-01-15');
    expect(s.count).toBe(4);
    expect(s.right).toBe(2);
    expect(s.wrong).toBe(2); // wrong + dont_know
    expect(s.accuracy).toBeCloseTo(0.5, 10);
  });

  it('goalPercent 按 count/goal 计算并封顶 100，goalReached 正确', () => {
    const s20 = computeTodayStats(log, NOW, 20);
    expect(s20.goal).toBe(20);
    expect(s20.goalPercent).toBe(20);
    expect(s20.goalReached).toBe(false);

    const s2 = computeTodayStats(log, NOW, 2);
    expect(s2.goalPercent).toBe(100);
    expect(s2.goalReached).toBe(true);

    const s1 = computeTodayStats(log, NOW, 1);
    expect(s1.goalPercent).toBe(100); // 400% 被封顶
    expect(s1.goalReached).toBe(true);

    const s0 = computeTodayStats(log, NOW, 0);
    expect(s0.goalPercent).toBe(0);
    expect(s0.goalReached).toBe(false);
  });

  it('没有流水时计数为 0 且不报错', () => {
    const s = computeTodayStats([], NOW, 20);
    expect(s.date).toBe('2026-01-15');
    expect(s.count).toBe(0);
    expect(s.right).toBe(0);
    expect(s.wrong).toBe(0);
    expect(s.accuracy).toBe(0);
    expect(s.goalPercent).toBe(0);
    expect(s.goalReached).toBe(false);
  });
});

/* ==========================================================================
 * 4. 连续打卡
 * ========================================================================== */

describe('computeStudyStreak', () => {
  it('今天与昨天都练 → 2', () => {
    const log = [makeLog(dayAt(0, 9), 'right'), makeLog(dayAt(-1, 9), 'right')];
    expect(computeStudyStreak(log, NOW)).toBe(2);
  });

  it('今天没练但昨天练过 → 1（今天不打断连续记录）', () => {
    const log = [makeLog(dayAt(-1, 9), 'right')];
    expect(computeStudyStreak(log, NOW)).toBe(1);
  });

  it('今天和昨天都没练 → 0', () => {
    const log = [makeLog(dayAt(-3, 9), 'right')];
    expect(computeStudyStreak(log, NOW)).toBe(0);
  });

  it('隔三天（3 天前练过）→ 0', () => {
    const log = [makeLog(dayAt(-2, 9), 'right'), makeLog(dayAt(-3, 9), 'right')];
    expect(computeStudyStreak(log, NOW)).toBe(0);
  });

  it('连续三天 → 3', () => {
    const log = [
      makeLog(dayAt(0, 9), 'right'),
      makeLog(dayAt(-1, 9), 'right'),
      makeLog(dayAt(-2, 9), 'right'),
    ];
    expect(computeStudyStreak(log, NOW)).toBe(3);
  });

  it('同一天多条流水只算一天', () => {
    const log = [
      makeLog(dayAt(0, 9), 'right'),
      makeLog(dayAt(0, 10), 'wrong'),
      makeLog(dayAt(0, 11), 'right'),
    ];
    expect(computeStudyStreak(log, NOW)).toBe(1);
  });

  it('空流水 → 0', () => {
    expect(computeStudyStreak([], NOW)).toBe(0);
  });
});

/* ==========================================================================
 * 5. 近 14 天活动
 * ========================================================================== */

describe('computeLast14DaysActivity', () => {
  it('长度恒为 14，日期升序，最后一项是今天', () => {
    const days = computeLast14DaysActivity([], NOW);
    expect(days).toHaveLength(14);
    expect(days[0].date).toBe('2026-01-02');
    expect(days[13].date).toBe('2026-01-15');
    for (let i = 1; i < days.length; i++) {
      expect(days[i].date > days[i - 1].date).toBe(true);
    }
    expect(days[13].label).toBe('01-15');
    expect(days[0].label).toBe('01-02');
  });

  it('每天的 count/right/wrong 口径正确', () => {
    const log = [
      makeLog(dayAt(0, 9), 'right'),
      makeLog(dayAt(0, 10), 'wrong'),
      makeLog(dayAt(0, 11), 'dont_know'),
      makeLog(dayAt(-1, 9), 'right'),
      makeLog(dayAt(-13, 9), 'right'),
    ];
    const days = computeLast14DaysActivity(log, NOW);
    expect(days).toHaveLength(14);

    const today = days[13];
    expect(today.count).toBe(3);
    expect(today.right).toBe(1);
    expect(today.wrong).toBe(2);

    const yesterday = days[12];
    expect(yesterday.count).toBe(1);
    expect(yesterday.right).toBe(1);
    expect(yesterday.wrong).toBe(0);

    expect(days[0].count).toBe(1); // 13 天前
    expect(days[1].count).toBe(0);
  });

  it('空流水 → 14 根 0 柱', () => {
    const days = computeLast14DaysActivity([], NOW);
    expect(days).toHaveLength(14);
    expect(days.every((d) => d.count === 0 && d.right === 0 && d.wrong === 0)).toBe(true);
  });
});
