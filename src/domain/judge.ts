/**
 * Pocket Quiz V2.0 — 判卷域（单题判定 / 章节与考点诊断 / 考场评分）
 *
 * 职责：
 * 1. 选择题判定（单选 / 多选均要求「完全匹配」才算对）；
 * 2. 证明题判定（用户对照得分点自评）；
 * 3. 章节 / 考点维度聚合诊断（最弱的排前面）；
 * 4. 模拟考场批量评分报告。
 *
 * 纯函数：不修改任何入参，不触碰全局状态。
 */

import type {
  ChoiceQuestion,
  DiagnosticBucket,
  ExamGradeReport,
  JudgeResult,
  ProofQuestion,
  Question,
  SessionStatus,
} from '../types';

/* ==========================================================================
 * 1. 选择题判定
 * ========================================================================== */

/**
 * 判定一道选择题。
 *
 * 规则：
 * - 选中集合与正确答案集合**完全一致**才算对（多选漏选或错选都判错）；
 * - 未选任何有效选项 → `outcome = 'dont_know'`；
 * - 选项 id 大小写不敏感（比较时统一转大写），返回的 id 使用题库里的原始 id；
 * - 用户传入的不存在选项 id 会被忽略（不算错选）。
 *
 * @param q           选择题
 * @param selectedIds 用户选中的选项 id 列表
 */
export function judgeChoiceQuestion(
  q: ChoiceQuestion,
  selectedIds: readonly string[],
): JudgeResult {
  // 原始 id -> 大写形式；大写形式 -> 原始 id
  const originalIdByUpper = new Map<string, string>();
  for (const opt of q.options) {
    const upper = String(opt.id).toUpperCase();
    if (!originalIdByUpper.has(upper)) originalIdByUpper.set(upper, opt.id);
  }

  const correctUpper = new Set<string>();
  for (const id of q.correctOptionIds) {
    const upper = String(id).toUpperCase();
    if (!originalIdByUpper.has(upper)) continue; // 题库里不存在的正确答案 id 忽略
    correctUpper.add(upper);
  }

  // 用户选择：忽略非法 id，并归一到题库原始 id
  const selectedUpper = new Set<string>();
  const selectedOriginal: string[] = [];
  for (const raw of selectedIds) {
    const upper = String(raw).toUpperCase();
    const original = originalIdByUpper.get(upper);
    if (original === undefined) continue; // 非法选项 id：忽略
    if (selectedUpper.has(upper)) continue; // 重复选择：去重
    selectedUpper.add(upper);
    selectedOriginal.push(original);
  }

  const missing: string[] = [];
  for (const [upper, original] of originalIdByUpper) {
    if (correctUpper.has(upper) && !selectedUpper.has(upper)) missing.push(original);
  }

  const extra: string[] = [];
  for (const upper of selectedUpper) {
    if (!correctUpper.has(upper)) {
      const original = originalIdByUpper.get(upper);
      if (original !== undefined) extra.push(original);
    }
  }

  const correct = missing.length === 0 && extra.length === 0;
  if (selectedUpper.size === 0) {
    // 未作答（点了「不知道」或一个选项都没选）
    return { correct: false, outcome: 'dont_know', missing, extra };
  }
  return { correct, outcome: correct ? 'right' : 'wrong', missing, extra };
}

/* ==========================================================================
 * 2. 证明题判定
 * ========================================================================== */

/**
 * 判定一道证明题。
 *
 * 证明题没有客观答案，由用户对照「关键思路 / 得分点」自评：
 * `selfCorrect === true` 记为答对，否则记为答错。
 *
 * @param q          证明题
 * @param selfCorrect 用户自评结果
 */
export function judgeProofQuestion(
  q: ProofQuestion,
  selfCorrect: boolean,
): JudgeResult {
  void q; // 证明题无需客观比对，仅依赖用户自评
  if (selfCorrect) {
    return { correct: true, outcome: 'right', missing: [], extra: [] };
  }
  return { correct: false, outcome: 'wrong', missing: [], extra: [] };
}

/* ==========================================================================
 * 3. 诊断分桶
 * ========================================================================== */

/** 可判分的作答条目 */
export interface JudgeableItem {
  question: Question;
  selectedOrigIds: string[];
  status: SessionStatus;
}

/** 单题归类结果 */
type ItemOutcome = 'correct' | 'wrong' | 'skipped';

/**
 * 归类一道作答：
 * - 选择题 → 一律按 `selectedOrigIds` 判定（考场答题过程中 UI 不逐题写 status，
 *   选项选中即算已作答；没选任何有效选项才算未作答）。`status` 对选择题仅作展示用。
 * - 证明题 → 靠 `status` 自评：`right` 算对，`wrong` / `dont_know` 算错，
 *   `unanswered` / `verifying` 算未作答（既不算对也不算错）。
 */
function classifyItem(item: JudgeableItem): ItemOutcome {
  if (item.question.kind === 'proof') {
    if (item.status === 'unanswered' || item.status === 'verifying') return 'skipped';
    return item.status === 'right' ? 'correct' : 'wrong';
  }
  const judged = judgeChoiceQuestion(item.question, item.selectedOrigIds);
  if (judged.outcome === 'dont_know') return 'skipped';
  return judged.correct ? 'correct' : 'wrong';
}

/** 分桶累加器 */
interface BucketAcc {
  total: number;
  correct: number;
  wrong: number;
}

/** 分桶排序：最弱在前（正确率升序），其次题量降序，最后按名称升序保证稳定 */
function sortBuckets(buckets: DiagnosticBucket[]): DiagnosticBucket[] {
  return buckets.sort((a, b) => {
    if (a.accuracy !== b.accuracy) return a.accuracy - b.accuracy;
    if (a.total !== b.total) return b.total - a.total;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}

/** 把累加结果转成 DiagnosticBucket */
function toBuckets(acc: Map<string, BucketAcc>): DiagnosticBucket[] {
  const buckets: DiagnosticBucket[] = [];
  for (const [name, stat] of acc) {
    const graded = stat.correct + stat.wrong;
    buckets.push({
      name,
      total: stat.total,
      correct: stat.correct,
      wrong: stat.wrong,
      accuracy: graded > 0 ? stat.correct / graded : 0,
    });
  }
  return sortBuckets(buckets);
}

/**
 * 按章节聚合诊断。
 *
 * 口径：
 * - `total` = 该章节的题数（含未作答的题）；
 * - `correct` = 判对的题数；
 * - `wrong` = 判错的题数 = `total - correct - 未作答数`；
 * - `accuracy` = `correct / (correct + wrong)`（分母为 0 时取 0）。
 *
 * 未作答（`status` 为 `unanswered` 或 `verifying`）既不计入 correct 也不计入 wrong。
 *
 * 排序：accuracy 升序（最弱的章节在前），其次 total 降序。
 *
 * @param items 考场作答条目
 */
export function buildCategoryBreakdown(items: readonly JudgeableItem[]): DiagnosticBucket[] {
  const acc = new Map<string, BucketAcc>();
  for (const item of items) {
    const name = item.question.category;
    const stat = acc.get(name) ?? { total: 0, correct: 0, wrong: 0 };
    stat.total += 1;
    const outcome = classifyItem(item);
    if (outcome === 'correct') stat.correct += 1;
    else if (outcome === 'wrong') stat.wrong += 1;
    acc.set(name, stat);
  }
  return toBuckets(acc);
}

/**
 * 按考点标签聚合诊断（同一题有多个标签时会分别计入每个标签的分桶）。
 *
 * 口径与 `buildCategoryBreakdown` 完全一致（total 含未作答，accuracy 分母为 correct + wrong）。
 *
 * 排序：accuracy 升序（最弱的考点在前），其次 total 降序。
 *
 * @param items 考场作答条目
 */
export function buildTagBreakdown(items: readonly JudgeableItem[]): DiagnosticBucket[] {
  const acc = new Map<string, BucketAcc>();
  for (const item of items) {
    const outcome = classifyItem(item);
    for (const tag of item.question.tags ?? []) {
      const stat = acc.get(tag) ?? { total: 0, correct: 0, wrong: 0 };
      stat.total += 1;
      if (outcome === 'correct') stat.correct += 1;
      else if (outcome === 'wrong') stat.wrong += 1;
      acc.set(tag, stat);
    }
  }
  return toBuckets(acc);
}

/* ==========================================================================
 * 4. 考场批量评分
 * ========================================================================== */

/**
 * 模拟考场批量评分。
 *
 * 口径：
 * - `total` = 题目总数；
 * - `correct` = 判对的题数；
 * - `wrong` = 真错的题数（选择判错、证明题自评为错 / 不知道）；
 * - `skipped` = 未作答的题数（`unanswered` / `verifying`）；
 * - `accuracy` = `correct / total`（total 为 0 时取 0）；
 * - `score` = 百分制得分 `round(correct / total * 100)`（total 为 0 时取 0）；
 * - `durationSeconds` 原样写入（负数归 0）。
 *
 * @param items           考场作答条目
 * @param durationSeconds 用时（秒）
 */
export function gradeExamPaper(
  items: readonly JudgeableItem[],
  durationSeconds: number,
): ExamGradeReport {
  const total = items.length;
  let correct = 0;
  let wrong = 0;
  let skipped = 0;

  for (const item of items) {
    const outcome = classifyItem(item);
    if (outcome === 'correct') correct += 1;
    else if (outcome === 'wrong') wrong += 1;
    else skipped += 1;
  }

  const accuracy = total > 0 ? correct / total : 0;
  const score = total > 0 ? Math.round((correct / total) * 100) : 0;
  const duration = Number.isFinite(durationSeconds) ? Math.max(0, durationSeconds) : 0;

  return {
    total,
    correct,
    wrong,
    skipped,
    accuracy,
    score,
    durationSeconds: duration,
    byCategory: buildCategoryBreakdown(items),
    byTag: buildTagBreakdown(items),
  };
}
