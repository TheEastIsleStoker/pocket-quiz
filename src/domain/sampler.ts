/**
 * Pocket Quiz V2.0 — 抽题域（随机抽题 / 顺序通关 / 模拟考场）
 *
 * 职责：
 * 1. 依据学习记录计算「智能权重」（错题本 / 到期 / 未做 / 易错 / 已熟练）；
 * 2. Efraimidis-Spirakis 加权无放回抽样（随机抽题的核心）；
 * 3. 顺序通关：按 orderIndex 顺序推进，支持「跳过已掌握 / 仅从未做过 / 断点续做」；
 * 4. 选项打乱守卫与 Fisher-Yates 打乱（保持原始选项 id，UI 靠它映射正确答案）；
 * 5. 模拟考场卷子生成：按章节占比 / 题型占比分配名额。
 *
 * 纯函数优先：不修改任何入参（题目数组、记录表、选项数组都只读），不触碰全局状态，
 * 所有随机源都可注入 rng，便于测试复现。
 */

import { makeQuestionKey } from '../types';
import type {
  ChoiceOption,
  ChoiceQuestion,
  Question,
  QuestionRecord,
  StatsMap,
} from '../types';
import { getMasteryStatus, isDueForReview } from './spaced-repetition';

/* ==========================================================================
 * 常量
 * ========================================================================== */

/** 未做过的新题权重 */
export const WEIGHT_UNSEEN = 4.5;
/** 错题本 / 到期待复习的权重（最高优先级） */
export const WEIGHT_PRIORITY = 6.0;
/** 易错（连续答错 >= 1）的权重 */
export const WEIGHT_SHAKY = 4.0;
/** 已熟练题的权重 */
export const WEIGHT_MASTERED = 1.0;

/** 依赖选项原顺序的表述：命中即禁止打乱 */
const ORDER_DEPENDENT_TEXT = /以上|上述|均不|全选/;

/* ==========================================================================
 * 1. 智能权重
 * ========================================================================== */

/**
 * 计算一道题在「随机抽题」中的抽取权重。
 *
 * 判定优先级固定：错题本 / 到期 > 未做过 > 易错 > 已熟练。
 *
 * - 错题本（`inWrongBook`）或已到复习时间（`isDueForReview`）→ 6.0（最高优先，先清错题）；
 * - 从未作答（没有记录或 `attempts === 0`）→ 4.5（优先扫盲新题）；
 * - 连续答错过（`wrongStreak >= 1`）→ 4.0（易错题重点复练）；
 * - 其余（已熟练）→ 1.0（保持随机性，避免刷已会的题）。
 *
 * @param rec 该题的学习记录；undefined 表示从未做过
 * @param nowMs 当前时间戳（ms）
 */
export function computeQuestionWeight(
  rec: QuestionRecord | undefined,
  nowMs: number,
): number {
  if (!rec) return WEIGHT_UNSEEN;
  if (rec.inWrongBook) return WEIGHT_PRIORITY;
  if (rec.manualMastered) return WEIGHT_MASTERED;
  if (isDueForReview(rec, nowMs)) return WEIGHT_PRIORITY;
  if (rec.attempts === 0) return WEIGHT_UNSEEN;
  if (rec.wrongStreak >= 1) return WEIGHT_SHAKY;
  return WEIGHT_MASTERED;
}

/* ==========================================================================
 * 2. 随机数工具
 * ========================================================================== */

/** 归一化 rng 输出到 [0,1)，防止注入的 rng 返回 1 造成越界 */
function randIndex(rng: () => number, n: number): number {
  const raw = rng();
  if (!Number.isFinite(raw)) return 0;
  const clamped = Math.min(Math.max(raw, 0), 0.999999999);
  return Math.floor(clamped * n);
}

/**
 * Fisher-Yates 洗牌（原地修改传入数组），返回同一数组。
 *
 * @param arr 待洗牌数组（调用方需保证是可变的副本）
 * @param rng 随机源，缺省 `Math.random`
 */
function shuffleInPlace<T>(arr: T[], rng: () => number): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randIndex(rng, i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/**
 * 均匀随机无放回抽取 count 个元素（Fisher-Yates 洗牌后取前 count 个）。
 */
function sampleUniform<T>(items: readonly T[], count: number, rng: () => number): T[] {
  if (count <= 0 || items.length === 0) return [];
  const copy = items.slice();
  shuffleInPlace(copy, rng);
  return copy.slice(0, Math.min(count, copy.length));
}

/* ==========================================================================
 * 3. 加权无放回抽样
 * ========================================================================== */

/**
 * Efraimidis-Spirakis 加权无放回抽样。
 *
 * 经典做法：为每个元素取 `u ∈ (0,1]`，计算 `score = u^(1/w)`，
 * 取 score 最大的 count 个。权重为 0 或负数的元素视为不可抽，直接跳过。
 *
 * @param items    候选元素
 * @param weightOf 权重计算函数
 * @param count    期望抽取数量（超过可用数量时返回全部可用元素；<= 0 返回空数组）
 * @param rng      随机源，缺省 `Math.random`（测试可注入确定性实现）
 * @returns 抽中的元素，按 score 降序排列
 */
export function sampleWeighted<T>(
  items: readonly T[],
  weightOf: (item: T) => number,
  count: number,
  rng: () => number = Math.random,
): T[] {
  if (count <= 0 || items.length === 0) return [];

  const scored: { item: T; score: number }[] = [];
  for (const item of items) {
    const w = weightOf(item);
    if (!Number.isFinite(w) || w <= 0) continue;
    // 归一化 rng 输出到 (0,1]，避免 0 导致 u^(1/w) 恒为 0
    const raw = rng();
    const u = !Number.isFinite(raw) ? 0.5 : raw <= 0 ? 1e-9 : Math.min(raw, 1);
    const score = Math.pow(u, 1 / w);
    scored.push({ item, score });
  }

  if (scored.length === 0) return [];
  // score 降序；分数相同时保持原有顺序（sort 稳定）
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.min(count, scored.length)).map((s) => s.item);
}

/* ==========================================================================
 * 4. 随机抽题
 * ========================================================================== */

/** 随机抽题的可选参数 */
export interface SampleRandomOptions {
  /** 是否启用智能权重，缺省 true（对应 UserPrefs.smartWeight） */
  smartWeight?: boolean;
  /** 随机源，缺省 `Math.random` */
  rng?: () => number;
  /** 当前时间戳（ms），缺省 `Date.now()` */
  nowMs?: number;
}

/**
 * 从候选题中随机抽取 count 道题。
 *
 * - `smartWeight = true`（缺省）：按 `computeQuestionWeight` 加权无放回抽取；
 * - `smartWeight = false`：均匀随机无放回抽取（Fisher-Yates）。
 *
 * @param questions 候选题
 * @param stats     学习记录表（key 由 `makeQuestionKey(bankId, questionId)` 生成）
 * @param count     期望题量（超过候选题数时返回全部）
 */
export function sampleRandomQuestions(
  questions: readonly Question[],
  stats: StatsMap,
  count: number,
  opts: SampleRandomOptions = {},
): Question[] {
  if (count <= 0 || questions.length === 0) return [];
  const rng = opts.rng ?? Math.random;
  const nowMs = opts.nowMs ?? Date.now();
  const smartWeight = opts.smartWeight ?? true;

  if (smartWeight) {
    return sampleWeighted(
      questions,
      (q) => computeQuestionWeight(stats[makeQuestionKey(q.bankId, q.id)], nowMs),
      count,
      rng,
    );
  }

  return sampleUniform(questions, count, rng);
}

/* ==========================================================================
 * 5. 顺序通关
 * ========================================================================== */

/** 顺序通关的可选参数 */
export interface SampleSequentialOptions {
  /** 跳过已掌握的题 */
  skipMastered?: boolean;
  /** 只保留从未做过的题 */
  onlyUnseen?: boolean;
  /** 起始游标：从 orderIndex >= cursor 的题开始，缺省 0 */
  cursor?: number;
  /** 最多返回多少题，缺省不限 */
  limit?: number;
  /** 当前时间戳（ms），缺省 `Date.now()` */
  nowMs?: number;
}

/** 顺序通关的结果 */
export interface SequentialSampleResult {
  /** 抽出的题目（按 orderIndex 升序） */
  questions: Question[];
  /** 下一题的 orderIndex（= 最后一道返回题的 orderIndex + 1；空结果时等于传入的 cursor） */
  nextCursor: number;
}

/**
 * 顺序通关抽题：按 `orderIndex` 升序推进。
 *
 * 过滤规则：`skipMastered` 跳过掌握状态为 `mastered` 的题；`onlyUnseen` 只保留从未做过的题。
 * `cursor` 表示从哪个 orderIndex 开始（用于「从上次位置继续」），`limit` 限制返回题量。
 *
 * @param questions 候选题（内部会按 orderIndex 升序排序，不修改入参数组）
 * @param stats     学习记录表
 */
export function sampleSequentialQuestions(
  questions: readonly Question[],
  stats: StatsMap,
  opts: SampleSequentialOptions = {},
): SequentialSampleResult {
  const cursor = Number.isFinite(opts.cursor) ? Math.max(0, Math.floor(opts.cursor as number)) : 0;
  const limit = Number.isFinite(opts.limit) ? Math.floor(opts.limit as number) : Number.POSITIVE_INFINITY;
  const nowMs = opts.nowMs ?? Date.now();

  const sorted = questions.slice().sort((a, b) => a.orderIndex - b.orderIndex);
  const picked: Question[] = [];

  for (const q of sorted) {
    if (q.orderIndex < cursor) continue;
    if (picked.length >= limit) break;

    const rec = stats[makeQuestionKey(q.bankId, q.id)];
    if (opts.skipMastered && getMasteryStatus(rec, nowMs) === 'mastered') continue;
    if (opts.onlyUnseen && rec && rec.attempts > 0) continue;

    picked.push(q);
  }

  const last = picked.length > 0 ? picked[picked.length - 1] : undefined;
  return {
    questions: picked,
    nextCursor: last ? last.orderIndex + 1 : cursor,
  };
}

/* ==========================================================================
 * 6. 选项打乱
 * ========================================================================== */

/**
 * 判断一道题是否允许打乱选项顺序。
 *
 * 守卫规则（与 v1 行为一致）：
 * - 证明题没有选项 → 不允许；
 * - 选项数 <= 2 → 不允许（打乱没有意义，且判断题依赖原顺序）；
 * - 题型为「判断题」→ 不允许；
 * - 任一选项文本包含「以上 / 上述 / 均不 / 全选」→ 不允许（这类选项依赖原顺序）。
 *
 * @param q 题目
 */
export function canShuffleOptions(q: Question): boolean {
  if (q.kind !== 'choice') return false;
  if (q.options.length <= 2) return false;
  if (q.originType === '判断题') return false;
  for (const opt of q.options) {
    if (ORDER_DEPENDENT_TEXT.test(opt.text)) return false;
  }
  return true;
}

/**
 * 打乱选择题的选项顺序。
 *
 * - `canShuffleOptions` 为 false 时原样返回（保持原顺序）；
 * - 否则用 Fisher-Yates 打乱（可注入 rng）。
 *
 * 返回的是全新的数组与全新的选项对象，绝不修改入参；
 * 选项 id 保持题库里的原始 id，UI 靠它映射 `correctOptionIds`。
 *
 * @param q   选择题
 * @param rng 随机源，缺省 `Math.random`
 */
export function shuffleQuestionOptions(
  q: ChoiceQuestion,
  rng: () => number = Math.random,
): ChoiceOption[] {
  const copied = q.options.map((opt) => ({ id: opt.id, text: opt.text }));
  if (!canShuffleOptions(q)) return copied;
  return shuffleInPlace(copied, rng);
}

/* ==========================================================================
 * 7. 模拟考场卷子
 * ========================================================================== */

/** 模拟考场组卷的可选参数 */
export interface BuildExamPaperOptions {
  /** 候选题池 */
  pool: readonly Question[];
  /** 目标题量 */
  total: number;
  /** 章节占比（相对权重，键为章节名），如 `{ '一、函数、极限与连续': 0.3 }` */
  categoryRatios?: Record<string, number>;
  /** 题型占比（相对权重），如 `{ choice: 0.8, proof: 0.2 }` */
  typeRatios?: { choice: number; proof: number };
  /** 随机源，缺省 `Math.random` */
  rng?: () => number;
}

/** 配额分配条目 */
interface QuotaEntry {
  key: string;
  weight: number;
}

/**
 * 按相对权重把 total 个名额分配给各条目（最大余数法）。
 *
 * 权重 <= 0 的条目分不到名额；若所有权重都无效则返回空表（调用方需回退到均匀策略）。
 */
function allocateQuota(total: number, entries: readonly QuotaEntry[]): Map<string, number> {
  const result = new Map<string, number>();
  const positive = entries.filter((e) => e.weight > 0 && Number.isFinite(e.weight));
  if (positive.length === 0 || total <= 0) return result;

  const sum = positive.reduce((acc, e) => acc + e.weight, 0);
  const remainders: { key: string; rem: number }[] = [];
  let assigned = 0;

  for (const e of positive) {
    const exact = (total * e.weight) / sum;
    const floor = Math.floor(exact);
    result.set(e.key, floor);
    assigned += floor;
    remainders.push({ key: e.key, rem: exact - floor });
  }

  let leftover = total - assigned;
  if (leftover > 0) {
    remainders.sort((a, b) => b.rem - a.rem);
    let i = 0;
    while (leftover > 0 && remainders.length > 0) {
      const entry = remainders[i % remainders.length];
      result.set(entry.key, (result.get(entry.key) ?? 0) + 1);
      leftover -= 1;
      i += 1;
    }
  }

  return result;
}

/** 题目去重键 */
function questionKey(q: Question): string {
  return `${q.bankId}::${q.id}`;
}

/**
 * 在一个分组（章节或全部题）内按题型配额抽题。
 */
function pickWithinGroup(
  groupQuestions: readonly Question[],
  quota: number,
  typeRatios: { choice: number; proof: number } | undefined,
  rng: () => number,
): Question[] {
  if (quota <= 0 || groupQuestions.length === 0) return [];

  const cw = typeRatios ? Math.max(0, typeRatios.choice) : 0;
  const pw = typeRatios ? Math.max(0, typeRatios.proof) : 0;
  if (!typeRatios || (cw <= 0 && pw <= 0)) {
    return sampleUniform(groupQuestions, quota, rng);
  }

  const choiceQs = groupQuestions.filter((q) => q.kind === 'choice');
  const proofQs = groupQuestions.filter((q) => q.kind === 'proof');
  const typeQuota = allocateQuota(quota, [
    { key: 'choice', weight: cw },
    { key: 'proof', weight: pw },
  ]);

  let choiceQuota = Math.min(typeQuota.get('choice') ?? 0, choiceQs.length);
  let proofQuota = Math.min(typeQuota.get('proof') ?? 0, proofQs.length);

  // 某一题型题量不足时，把剩余名额补给另一个还有富余的题型
  let deficit = quota - choiceQuota - proofQuota;
  if (deficit > 0) {
    const order: ('choice' | 'proof')[] = cw >= pw ? ['choice', 'proof'] : ['proof', 'choice'];
    for (const kind of order) {
      if (deficit <= 0) break;
      const spare = kind === 'choice' ? choiceQs.length - choiceQuota : proofQs.length - proofQuota;
      const add = Math.min(deficit, Math.max(0, spare));
      if (kind === 'choice') choiceQuota += add;
      else proofQuota += add;
      deficit -= add;
    }
  }

  const picked = [
    ...sampleUniform(choiceQs, choiceQuota, rng),
    ...sampleUniform(proofQs, proofQuota, rng),
  ];

  // 组内题量本身不足时，用组内剩余补齐
  if (picked.length < quota) {
    const pickedSet = new Set(picked.map(questionKey));
    const rest = groupQuestions.filter((q) => !pickedSet.has(questionKey(q)));
    picked.push(...sampleUniform(rest, quota - picked.length, rng));
  }

  return picked;
}

/**
 * 全局补齐：从剩余候选题里继续抽题，尽量维持题型占比。
 */
function fillRemaining(
  remaining: readonly Question[],
  count: number,
  typeRatios: { choice: number; proof: number } | undefined,
  rng: () => number,
): Question[] {
  if (count <= 0 || remaining.length === 0) return [];
  const pool = remaining.slice();

  // 只有给了题型占比才按题型偏好补齐，否则保持均匀随机
  let useTypes = false;
  let desiredChoice = 0;
  let desiredProof = 0;
  if (typeRatios) {
    const cw = Math.max(0, typeRatios.choice);
    const pw = Math.max(0, typeRatios.proof);
    if (cw > 0 || pw > 0) {
      useTypes = true;
      const q = allocateQuota(count, [
        { key: 'choice', weight: cw },
        { key: 'proof', weight: pw },
      ]);
      desiredChoice = q.get('choice') ?? 0;
      desiredProof = q.get('proof') ?? 0;
    }
  }

  const chosen: Question[] = [];
  while (chosen.length < count && pool.length > 0) {
    let preferred: 'choice' | 'proof' | null = null;
    if (useTypes) {
      const curChoice = chosen.filter((q) => q.kind === 'choice').length;
      const curProof = chosen.length - curChoice;
      const defChoice = desiredChoice - curChoice;
      const defProof = desiredProof - curProof;
      if (defChoice > 0 && defProof <= 0) preferred = 'choice';
      else if (defProof > 0 && defChoice <= 0) preferred = 'proof';
      else if (defChoice > 0 && defProof > 0) preferred = defChoice >= defProof ? 'choice' : 'proof';
    }

    let candidates = pool;
    if (preferred) {
      const typed = pool.filter((q) => q.kind === preferred);
      if (typed.length > 0) candidates = typed;
    }
    const pick = candidates[randIndex(rng, candidates.length)];
    pool.splice(pool.indexOf(pick), 1);
    chosen.push(pick);
  }

  return chosen;
}

/**
 * 生成模拟考场卷子。
 *
 * `categoryRatios` 与 `typeRatios` 都是**相对权重**而非绝对百分比：
 * 名额按权重用最大余数法分配（先取整，再按小数余数从大到小补齐余数名额）。
 *
 * - 同时给出两者：先按章节配额选题，再在章节内按题型配额选，配额不足时用剩余候选题补齐；
 * - 只给出其一：只用该维度分配额，另一维度不限制；
 * - 都没给出：纯随机抽取。
 *
 * 选出的题目会去重，并最终打乱顺序（考场不按章节排列）。
 *
 * @param opts 组卷参数
 */
export function buildExamPaper(opts: BuildExamPaperOptions): Question[] {
  const rng = opts.rng ?? Math.random;
  const total = Number.isFinite(opts.total) ? Math.floor(opts.total) : 0;
  if (total <= 0 || opts.pool.length === 0) return [];

  // 去重：同一题只出现一次
  const seen = new Set<string>();
  const pool: Question[] = [];
  for (const q of opts.pool) {
    const key = questionKey(q);
    if (seen.has(key)) continue;
    seen.add(key);
    pool.push(q);
  }

  const target = Math.min(total, pool.length);
  const categoryRatios = opts.categoryRatios;
  const typeRatios = opts.typeRatios;

  if (!categoryRatios && !typeRatios) {
    return sampleUniform(pool, target, rng);
  }

  // 1) 章节配额
  const groups: { quota: number; questions: Question[] }[] = [];
  if (categoryRatios) {
    const entries: QuotaEntry[] = Object.keys(categoryRatios).map((key) => ({
      key,
      weight: categoryRatios[key] ?? 0,
    }));
    const quotaMap = allocateQuota(target, entries);
    if (quotaMap.size === 0) {
      // 权重全部无效 → 退化为纯随机
      return sampleUniform(pool, target, rng);
    }
    for (const entry of entries) {
      const questions = pool.filter((q) => q.category === entry.key);
      groups.push({ quota: quotaMap.get(entry.key) ?? 0, questions });
    }
  } else {
    groups.push({ quota: target, questions: pool });
  }

  // 2) 按章节配额 + 章节内题型配额选题
  const selected: Question[] = [];
  const selectedKeys = new Set<string>();
  for (const group of groups) {
    const picked = pickWithinGroup(group.questions, group.quota, typeRatios, rng);
    for (const q of picked) {
      const key = questionKey(q);
      if (selectedKeys.has(key)) continue;
      selectedKeys.add(key);
      selected.push(q);
    }
  }

  // 3) 配额不足时用剩余候选题补齐
  if (selected.length < target) {
    const remaining = pool.filter((q) => !selectedKeys.has(questionKey(q)));
    const filler = fillRemaining(remaining, target - selected.length, typeRatios, rng);
    for (const q of filler) {
      const key = questionKey(q);
      if (selectedKeys.has(key)) continue;
      selectedKeys.add(key);
      selected.push(q);
    }
  }

  // 4) 最终打乱顺序（考场不按章节顺序）
  return shuffleInPlace(selected, rng);
}
