/**
 * Pocket Quiz V2.0 — 统计分析域
 *
 * 职责：章节掌握度、弱项考点排行、今日统计、连续打卡、近 14 天活动。
 * 纯函数模块：不修改入参、不依赖 DOM、不发起网络请求。
 */

import { makeQuestionKey } from '../types';
import type {
  ActivityDay,
  AttemptLogEntry,
  ChapterMastery,
  Question,
  StatsMap,
  TagStat,
  TodayStats,
} from '../types';

/** 近 14 天活动窗口长度 */
const ACTIVITY_WINDOW_DAYS = 14;

/* ==========================================================================
 * 内部工具
 * ========================================================================== */

/** 补零到两位 */
function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * 把时间戳格式化为**本地时区**的 YYYY-MM-DD（注意不是 UTC）。
 */
function toLocalDateStr(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * 按**日历日**偏移时间戳（按本地时区加减天数，避免夏令时/时区导致的 23/25 小时误差）。
 */
function addLocalDays(ts: number, days: number): number {
  const d = new Date(ts);
  d.setDate(d.getDate() + days);
  return d.getTime();
}

/** 取值并夹到 [0, 1] */
function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

/** 安全读取学习记录 */
function pickRecord(stats: StatsMap | undefined, key: string) {
  if (!stats) return undefined;
  const rec = stats[key];
  return rec && typeof rec === 'object' ? rec : undefined;
}

/* ==========================================================================
 * 1. 章节掌握度
 * ========================================================================== */

/** 章节聚合用的中间结构 */
interface ChapterAggregate {
  bankId: string;
  category: string;
  total: number;
  attempted: number;
  correct: number;
  wrong: number;
  /** 组内所有已做题的 attempts 之和 */
  attempts: number;
  /** 组内所有已做题的 wrongStreak 之和 */
  wrongStreak: number;
  wrongBookCount: number;
}

/**
 * 计算各章节（category）的掌握度。
 *
 * 分组口径：按 `bankId + category` 分组（跨题库同名章节分开统计），
 * `scopedKey` 使用 `makeQuestionKey(bankId, category)`，与题库筛选用的作用域章节 key 一致。
 *
 * 统计口径：
 * - `total` = 组内总题数；`attempted` = 组内有记录且 `attempts > 0` 的题数。
 * - `correct` = 这些题的 `rightCount` 之和；`wrong` = 这些题的 `totalWrong` 之和。
 * - `accuracy` = `correct / (correct + wrong)`，分母为 0 时取 0。
 * - `mastery` = `0.5 * max(0, 1 - wrongStreak之和 / attempts之和) + 0.5 * min(1, rightCount之和 / attempts之和)`：
 *   前半部分衡量「连续未掌握惩罚」（错得越连续掌握度越低），后半部分衡量「命中率」，
 *   两者均归一到 0~1 后等权相加；未做过任何题的章节掌握度为 0。
 * - `wrongBookCount` = 组内在错题本中的题数。
 *
 * 排序：最弱在前（accuracy 升序，其次 attempted 升序），UI 可直接取第一个做「专项突破」。
 */
export function computeChapterMastery(
  questions: readonly Question[],
  stats: StatsMap,
): ChapterMastery[] {
  const groups = new Map<string, ChapterAggregate>();

  for (const q of questions) {
    if (!q) continue;
    const bankId = String(q.bankId ?? '');
    const category = String(q.category ?? '');
    const scopedKey = makeQuestionKey(bankId, category);

    let g = groups.get(scopedKey);
    if (!g) {
      g = {
        bankId,
        category,
        total: 0,
        attempted: 0,
        correct: 0,
        wrong: 0,
        attempts: 0,
        wrongStreak: 0,
        wrongBookCount: 0,
      };
      groups.set(scopedKey, g);
    }

    g.total += 1;

    const rec = pickRecord(stats, makeQuestionKey(bankId, String(q.id)));
    if (!rec || !(rec.attempts > 0)) continue;

    g.attempted += 1;
    g.correct += rec.rightCount ?? 0;
    g.wrong += rec.totalWrong ?? 0;
    g.attempts += rec.attempts;
    g.wrongStreak += rec.wrongStreak ?? 0;
    if (rec.inWrongBook) g.wrongBookCount += 1;
  }

  const result: ChapterMastery[] = [];
  groups.forEach((g, scopedKey) => {
    const decided = g.correct + g.wrong;
    const accuracy = decided > 0 ? g.correct / decided : 0;
    const consistency = g.attempts > 0 ? Math.max(0, 1 - g.wrongStreak / g.attempts) : 0;
    const hitRate = g.attempts > 0 ? Math.min(1, g.correct / g.attempts) : 0;
    const mastery = g.attempts > 0 ? clamp01(0.5 * consistency + 0.5 * hitRate) : 0;

    result.push({
      scopedKey,
      bankId: g.bankId,
      category: g.category,
      total: g.total,
      attempted: g.attempted,
      correct: g.correct,
      wrong: g.wrong,
      accuracy,
      mastery,
      wrongBookCount: g.wrongBookCount,
    });
  });

  result.sort((a, b) => {
    if (a.accuracy !== b.accuracy) return a.accuracy - b.accuracy;
    if (a.attempted !== b.attempted) return a.attempted - b.attempted;
    return a.category.localeCompare(b.category, 'zh-CN');
  });

  return result;
}

/* ==========================================================================
 * 2. 弱项考点
 * ========================================================================== */

/** 考点聚合用的中间结构 */
interface TagAggregate {
  attempts: number;
  correct: number;
  wrong: number;
}

/**
 * 统计考点（tag）维度的薄弱排行。
 *
 * 口径：遍历每道题的 `tags`，用 `makeQuestionKey(bankId, q.id)` 查学习记录，
 * 把 `attempts` / `rightCount` / `totalWrong` 按 tag 聚合（同一题内重复标签只计一次）。
 *
 * - 只保留 `attempts >= minAttempts` 的考点。
 * - `errorRate` = `wrong / (correct + wrong)`（分母为 0 取 0），`accuracy` = `1 - errorRate`。
 * - 排序：错误率降序（最弱在前），错误率相同按 attempts 降序。
 */
export function computeWeakestTags(
  questions: readonly Question[],
  stats: StatsMap,
  minAttempts = 1,
): TagStat[] {
  const tags = new Map<string, TagAggregate>();
  const threshold = Number.isFinite(minAttempts) ? minAttempts : 1;

  for (const q of questions) {
    if (!q) continue;
    const list = Array.isArray(q.tags) ? q.tags : [];
    const unique = new Set<string>();
    for (const t of list) {
      if (typeof t === 'string' && t) unique.add(t);
    }
    if (unique.size === 0) continue;

    const rec = pickRecord(stats, makeQuestionKey(String(q.bankId ?? ''), String(q.id)));
    if (!rec) continue;

    for (const tag of unique) {
      let agg = tags.get(tag);
      if (!agg) {
        agg = { attempts: 0, correct: 0, wrong: 0 };
        tags.set(tag, agg);
      }
      agg.attempts += rec.attempts ?? 0;
      agg.correct += rec.rightCount ?? 0;
      agg.wrong += rec.totalWrong ?? 0;
    }
  }

  const result: TagStat[] = [];
  tags.forEach((agg, tag) => {
    if (agg.attempts < threshold) return;
    const decided = agg.correct + agg.wrong;
    const errorRate = decided > 0 ? agg.wrong / decided : 0;
    result.push({
      tag,
      attempts: agg.attempts,
      correct: agg.correct,
      wrong: agg.wrong,
      errorRate,
      accuracy: 1 - errorRate,
    });
  });

  result.sort((a, b) => {
    if (a.errorRate !== b.errorRate) return b.errorRate - a.errorRate;
    if (a.attempts !== b.attempts) return b.attempts - a.attempts;
    return a.tag.localeCompare(b.tag, 'zh-CN');
  });

  return result;
}

/* ==========================================================================
 * 3. 今日统计
 * ========================================================================== */

/**
 * 计算今日练习统计（按本地时区划分自然日）。
 *
 * - `count` = 今天的作答流水条数；`right` = `outcome === 'right'`；`wrong` = 其余（wrong / dont_know）。
 * - `accuracy` = `right / count`，count 为 0 时取 0。
 * - `goalPercent` = `min(100, round(count / goal * 100))`，goal <= 0 时按 0 处理。
 * - `goalReached` = goal > 0 且 count >= goal。
 */
export function computeTodayStats(
  attemptLog: readonly AttemptLogEntry[],
  nowMs: number,
  goal: number,
): TodayStats {
  const today = toLocalDateStr(nowMs);
  let count = 0;
  let right = 0;

  for (const e of attemptLog) {
    if (!e || !Number.isFinite(e.ts)) continue;
    if (toLocalDateStr(e.ts) !== today) continue;
    count += 1;
    if (e.outcome === 'right') right += 1;
  }

  const wrong = count - right;
  const accuracy = count > 0 ? right / count : 0;
  const safeGoal = Number.isFinite(goal) && goal > 0 ? goal : 0;
  const goalPercent = safeGoal > 0 ? Math.min(100, Math.round((count / safeGoal) * 100)) : 0;
  const goalReached = safeGoal > 0 && count >= safeGoal;

  return {
    date: today,
    count,
    right,
    wrong,
    accuracy,
    goal: Number.isFinite(goal) ? goal : 0,
    goalPercent,
    goalReached,
  };
}

/* ==========================================================================
 * 4. 连续打卡
 * ========================================================================== */

/**
 * 计算连续学习天数（连续打卡）。
 *
 * 把流水按本地日期去重后，从今天（或今天未练时的昨天）往前逐日计数：
 * - 今天练过：从今天开始往前数连续的天数。
 * - 今天没练但昨天练过：从昨天开始往前数（今天不打断连续记录）。
 * - 今天和昨天都没练：0。
 */
export function computeStudyStreak(
  attemptLog: readonly AttemptLogEntry[],
  nowMs: number,
): number {
  const days = new Set<string>();
  for (const e of attemptLog) {
    if (!e || !Number.isFinite(e.ts)) continue;
    const d = toLocalDateStr(e.ts);
    if (d) days.add(d);
  }
  if (days.size === 0) return 0;

  const today = toLocalDateStr(nowMs);
  let cursor: number;
  if (days.has(today)) {
    cursor = nowMs;
  } else {
    const yesterday = toLocalDateStr(addLocalDays(nowMs, -1));
    if (!days.has(yesterday)) return 0;
    cursor = addLocalDays(nowMs, -1);
  }

  let streak = 0;
  let cur = cursor;
  // 最多回溯一年，避免异常数据造成死循环
  for (let i = 0; i < 400; i++) {
    if (!days.has(toLocalDateStr(cur))) break;
    streak += 1;
    cur = addLocalDays(cur, -1);
  }
  return streak;
}

/* ==========================================================================
 * 5. 近 14 天活动
 * ========================================================================== */

/**
 * 计算近 14 天（今天往前共 14 个自然日，含今天）每日活动量。
 *
 * 返回数组长度恒为 14，日期升序（最早的一天在前，最后一项是今天）：
 * - `date` = 本地时区 YYYY-MM-DD；`label` = MM-DD。
 * - `count` = 当天流水条数；`right` / `wrong` 口径与今日统计一致。
 */
export function computeLast14DaysActivity(
  attemptLog: readonly AttemptLogEntry[],
  nowMs: number,
): ActivityDay[] {
  const buckets = new Map<string, { count: number; right: number }>();
  for (const e of attemptLog) {
    if (!e || !Number.isFinite(e.ts)) continue;
    const d = toLocalDateStr(e.ts);
    if (!d) continue;
    let b = buckets.get(d);
    if (!b) {
      b = { count: 0, right: 0 };
      buckets.set(d, b);
    }
    b.count += 1;
    if (e.outcome === 'right') b.right += 1;
  }

  const days: ActivityDay[] = [];
  for (let i = ACTIVITY_WINDOW_DAYS - 1; i >= 0; i--) {
    const ts = addLocalDays(nowMs, -i);
    const date = toLocalDateStr(ts);
    const b = buckets.get(date);
    const count = b ? b.count : 0;
    const right = b ? b.right : 0;
    days.push({
      date,
      label: date.slice(5),
      count,
      right,
      wrong: count - right,
    });
  }
  return days;
}
