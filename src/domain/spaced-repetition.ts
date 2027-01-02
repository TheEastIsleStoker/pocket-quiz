/**
 * Pocket Quiz V2.0 — 间隔重复调度（SM-2 / FSRS-lite）
 *
 * 职责：
 * 1. 依据一次作答结果（right / wrong / dont_know）更新单题学习记录；
 * 2. 维护「易错预警」计数（wrongStreak）与「错题本」状态机（自动入本 / 自动毕业）；
 * 3. 依据 SM-2 规则计算下次复习时间与难度因子；
 * 4. 提供到期判定与掌握状态判定。
 *
 * 纯函数、无副作用、无依赖：不修改传入的 record，一律返回新对象。
 */

import {
  DAY_MS,
  DEFAULT_EASE_FACTOR,
  MAX_EASE_FACTOR,
  MAX_INTERVAL_DAYS,
  MIN_EASE_FACTOR,
  SHORT_REVIEW_MS,
} from '../types';
import type { AttemptOutcome, AttemptResult, MasteryStatus, QuestionRecord } from '../types';

/**
 * 依据一次作答结果推进学习记录。
 *
 * @param record 修改前的学习记录（不会被就地修改）
 * @param outcome 本次作答结果
 * @param nowMs 本次作答的时间戳（ms）
 */
export function applyAttempt(
  record: QuestionRecord,
  outcome: AttemptOutcome,
  nowMs: number,
): AttemptResult {
  // 修改前的深拷贝快照（撤销用）。QuestionRecord 全部字段均为标量，展开即为独立深拷贝。
  const previous: QuestionRecord = { ...record };

  // 新的记录对象，绝不污染入参
  const next: QuestionRecord = { ...record };
  next.attempts = record.attempts + 1;
  next.lastPracticedAt = nowMs;

  let graduatedThisTurn = false;
  let autoAddedThisTurn = false;

  // 存档可能存在脏数据：难度因子非法时回退到默认值，避免污染后续排期
  const ease =
    Number.isFinite(record.easeFactor) && record.easeFactor > 0
      ? record.easeFactor
      : DEFAULT_EASE_FACTOR;

  if (outcome === 'right') {
    next.rightCount = record.rightCount + 1;
    next.rightStreak = record.rightStreak + 1;

    // 易错预警衰减：不在错题本时，答对一次抵消 1 次未掌握
    if (!record.inWrongBook && record.wrongStreak > 0) {
      next.wrongStreak = Math.max(0, record.wrongStreak - 1);
    }

    // 错题本毕业：在错题本里连续答对 2 次自动毕业
    if (record.inWrongBook) {
      next.wbRightStreak = record.wbRightStreak + 1;
      if (next.wbRightStreak >= 2) {
        next.inWrongBook = false;
        next.wrongStreak = 0;
        next.wbRightStreak = 0;
        next.wrongReason = '';
        next.graduatedCount = record.graduatedCount + 1;
        graduatedThisTurn = true;
      }
    }

    // SM-2 排期（间隔按更新前的难度因子计算，再更新难度因子）
    const interval = Number.isFinite(record.intervalDays) ? record.intervalDays : 0;
    if (interval <= 0) {
      next.intervalDays = 1;
    } else if (interval < 6) {
      next.intervalDays = 6;
    } else {
      next.intervalDays = Math.min(MAX_INTERVAL_DAYS, Math.round(interval * ease));
    }
    next.easeFactor = Math.min(MAX_EASE_FACTOR, +(ease + 0.08).toFixed(2));
    next.nextReviewAt = nowMs + next.intervalDays * DAY_MS;
  } else {
    // 'wrong' 与 'dont_know' 同等对待：清除手动掌握状态，重新进入复习与错题跟踪
    next.totalWrong = record.totalWrong + 1;
    next.wrongStreak = record.wrongStreak + 1;
    next.rightStreak = 0;
    next.wbRightStreak = 0;
    next.manualMastered = false;

    next.intervalDays = 1;
    next.easeFactor = Math.max(MIN_EASE_FACTOR, +(ease - 0.2).toFixed(2));
    next.nextReviewAt = nowMs + SHORT_REVIEW_MS;

    // 连续 2 次未掌握且尚未在错题本中 → 自动入本
    if (next.wrongStreak >= 2 && !record.inWrongBook) {
      next.inWrongBook = true;
      next.wrongReason = 'auto';
      next.addedAt = nowMs;
      autoAddedThisTurn = true;
    }
  }

  return { record: next, previous, graduatedThisTurn, autoAddedThisTurn };
}

/**
 * 判断一道题当前是否到期需要复习。
 *
 * - 已作答且 `nextReviewAt` 已到；
 * - 或处于错题本中且距上次作答已满 12 小时（错题至少隔半天回炉一次）。
 * - 从未作答的题永远不判为到期。
 */
export function isDueForReview(rec: QuestionRecord, nowMs: number): boolean {
  if (!rec) return false;
  if (rec.manualMastered && !rec.inWrongBook) return false;
  if (rec.attempts <= 0) return false;
  if (rec.nextReviewAt > 0 && rec.nextReviewAt <= nowMs) return true;
  if (rec.inWrongBook && nowMs - rec.lastPracticedAt >= SHORT_REVIEW_MS) return true;
  return false;
}

/**
 * 判定一道题的掌握状态。
 *
 * 判定优先级固定：unseen → wrongbook → manualMastered → due → shaky → mastered → learning。
 */
export function getMasteryStatus(
  rec: QuestionRecord | undefined,
  nowMs: number,
): MasteryStatus {
  if (!rec) return 'unseen';
  if (rec.inWrongBook) return 'wrongbook';
  if (rec.manualMastered) return 'mastered';
  if (rec.attempts <= 0) return 'unseen';
  if (isDueForReview(rec, nowMs)) return 'due';
  if (rec.wrongStreak >= 1) return 'shaky';
  if (rec.rightStreak >= 3 && rec.rightCount >= 3 && rec.wrongStreak === 0) return 'mastered';
  return 'learning';
}
