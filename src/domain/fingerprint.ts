/**
 * Pocket Quiz V2.0 — 题目指纹（稳定哈希）与历史迁移
 *
 * 职责：
 * 1. 提供 FNV-1a 64 位哈希（BigInt 实现，输出 16 位小写 hex）；
 * 2. 提供题干/选项归一化，保证「排版差异」不影响指纹；
 * 3. 依据指纹在题号漂移后找回用户的历史学习记录。
 *
 * 纯函数模块：不修改入参、不依赖 DOM、不发起网络请求。
 */

import { makeQuestionKey, parseQuestionKey } from '../types';
import type { Bank, Question, StatsMap } from '../types';

/* ==========================================================================
 * 常量
 * ========================================================================== */

/** FNV-1a 64 位偏移基数 */
const FNV_OFFSET_BASIS = 0xcbf29ce484222325n;

/** FNV-1a 64 位质数 */
const FNV_PRIME = 0x100000001b3n;

/** 64 位无符号掩码 */
const MASK_64 = 0xffffffffffffffffn;

const FULLWIDTH_PUNCTUATION: Record<string, string> = {
  '，': ',', '。': '.', '；': ';', '：': ':', '！': '!', '？': '?',
  '（': '(', '）': ')', '【': '[', '】': ']', '“': '"', '”': '"', '‘': "'", '’': "'",
};

/* ==========================================================================
 * 哈希
 * ========================================================================== */

/**
 * 计算 FNV-1a 64 位哈希，返回 16 位小写 hex（不足左补 0）。
 *
 * 按 UTF-8 字节逐个迭代，因此中英文与 emoji 的结果一致稳定。
 */
export function fnv1a64(input: string): string {
  const text = typeof input === 'string' ? input : String(input ?? '');
  const bytes = new TextEncoder().encode(text);
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= BigInt(bytes[i]);
    hash = (hash * FNV_PRIME) & MASK_64;
  }
  return hash.toString(16).padStart(16, '0');
}

/* ==========================================================================
 * 归一化
 * ========================================================================== */

/** 只统一中英文标点宽度和连续空白，不折叠大小写、数字边界或数学符号。 */
export function normalizeForFingerprint(text: string): string {
  return text.trim().replace(/\s+/gu, ' ').replace(/[，。；：！？（）【】“”‘’]/gu, ch => FULLWIDTH_PUNCTUATION[ch]);
}

/* ==========================================================================
 * 题目指纹
 * ========================================================================== */

/** 选项与答案不依赖展示顺序；配图路径和证明步骤顺序有意义。 */
export function computeFingerprint(q: {
  stem: string;
  kind?: Question['kind'];
  mode?: Question['mode'];
  options?: readonly { id?: string; text: string }[];
  correctOptionIds?: readonly string[];
  keyIdea?: string;
  proofSteps?: readonly string[];
  images?: readonly string[];
  explanationImages?: readonly string[];
}): string {
  const content = q.kind === 'proof' || (q.kind === undefined && (q.keyIdea !== undefined || q.proofSteps !== undefined))
    ? [normalizeForFingerprint(q.keyIdea ?? ''), q.proofSteps?.map(normalizeForFingerprint) ?? []]
    : [
        q.options?.map(({ id, text }): [string, string] => [id ?? '', normalizeForFingerprint(text)])
          .sort(([a, x], [b, y]) => a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0) ?? [],
        q.correctOptionIds ? [...q.correctOptionIds].sort() : [],
      ];
  return 'v2:' + fnv1a64(JSON.stringify([
    q.kind, q.mode, normalizeForFingerprint(q.stem), content, q.images ?? [], q.explanationImages ?? [],
  ]));
}

/** 旧算法会丢掉数学符号、答案等信息，只在原题号核对，不用于跨题号迁移。 */
function legacyFingerprint(q: Question): string {
  const normalize = (text: string) =>
    text.replace(/[\s，。、；：？！“”‘’（）《》【】…—,.;:?!"'()[\]{}]/gu, '').toLowerCase();
  const options = q.kind === 'choice' ? q.options.map(o => normalize(o.text)).sort() : [];
  return fnv1a64([normalize(q.stem), ...options].join('\u0001'));
}

/* ==========================================================================
 * 历史迁移
 * ========================================================================== */

/** 按旧记录计数，只统计本次加载的题库。 */
export interface MigrationReport {
  /** 同题号指纹匹配或未记录指纹，原位保留 */
  preserved: number;
  /** 安全迁入新题号的记录数 */
  migrated: number;
  /** 找不到对应题目的记录数 */
  orphaned: number;
  /** 同指纹源或目标不唯一，未擅自分配 */
  ambiguous: number;
  /** 目标已被占用，或阻塞链被整体撤销 */
  conflicts: number;
}

/** 只迁移可安全落位的记录，未解决的记录保留原 key。 */
export function migrateStatsByFingerprint(
  banks: readonly Bank[],
  stats: StatsMap,
): { stats: StatsMap; report: MigrationReport } {
  const { stats: next, report } = reconcile(banks, stats, false);
  return { stats: next, report };
}

/** 应用加载时另存被复用题号占用的旧历史，避免新题显示、覆盖旧题的笔记和错题状态。 */
export function reconcileBankStats(bank: Bank, stats: StatsMap) {
  return reconcile([bank], stats, true);
}

function reconcile(banks: readonly Bank[], stats: StatsMap, isolate: boolean) {
  const report: MigrationReport = { preserved: 0, migrated: 0, orphaned: 0, ambiguous: 0, conflicts: 0 };
  const records = new Map<string, Set<string>>();
  for (const bank of banks) records.set(bank.bankId, new Set());
  for (const key of Object.keys(stats)) {
    const parsed = parseQuestionKey(key);
    if (parsed && stats[key]) records.get(parsed.bankId)?.add(key);
  }

  const moves = new Map<string, string>();
  const upgrades = new Map<string, string>();
  for (const bank of banks) {
    const displaced = records.get(bank.bankId)!;
    if (!displaced.size) continue;

    // 第一阶段：先锁定原位记录，再为尚未认领的题目建索引。
    const reserved = new Set<string>();
    const targets = new Map<string, string | null>();
    const current = new Set<string>();
    for (const q of bank.questions) {
      const key = makeQuestionKey(bank.bankId, q.id);
      current.add(key);
      const fp = computeFingerprint(q);
      const record = stats[key];
      const old = record?.fingerprint;
      if (record && (!old || old === fp || (/^[0-9a-f]{16}$/.test(old) && old === legacyFingerprint(q)))) {
        report.preserved++;
        displaced.delete(key);
        reserved.add(fp);
        if (isolate && old !== fp) upgrades.set(key, fp);
      } else {
        // null 表示不唯一，绝不按题库顺序猜测。
        targets.set(fp, targets.has(fp) ? null : key);
      }
    }

    // 第二阶段：仅允许未匹配集合中的一对一映射。
    const sources = new Map<string, number>();
    for (const key of displaced) {
      const fp = stats[key].fingerprint;
      if (fp) sources.set(fp, (sources.get(fp) ?? 0) + 1);
    }
    for (const key of displaced) {
      const fp = stats[key].fingerprint;
      const target = fp ? targets.get(fp) : undefined;
      if (target === undefined) {
        if (fp && reserved.has(fp)) report.conflicts++;
        else report.orphaned++;
      } else if (target === null || sources.get(fp!) !== 1) {
        report.ambiguous++;
      } else {
        moves.set(key, target);
        report.migrated++;
        continue;
      }
      if (isolate && current.has(key)) {
        const base = `~orphan:${parseQuestionKey(key)!.questionId}`;
        let archive = makeQuestionKey(bank.bankId, base);
        let suffix = 1;
        while (stats[archive] || current.has(archive)) {
          archive = makeQuestionKey(bank.bankId, `${base}:${suffix++}`);
        }
        current.add(archive);
        moves.set(key, archive);
      }
    }
  }

  // 末端被不能迁走的记录占用时，沿逆向索引撤销整条链；闭环不受影响。
  if (!isolate && moves.size) {
    const predecessors = new Map<string, string>();
    for (const [from, to] of moves) predecessors.set(to, from);
    for (const end of predecessors.keys()) {
      if (!stats[end] || moves.has(end)) continue;
      let from = predecessors.get(end);
      while (from && moves.delete(from)) {
        report.migrated--;
        report.conflicts++;
        from = predecessors.get(from);
      }
    }
  }

  // 统一从原快照读取，先清空所有源位置，再写目标，交换与环无需临时题号。
  const changed = moves.size > 0 || upgrades.size > 0;
  const next = changed || !isolate ? { ...stats } : stats;
  for (const key of moves.keys()) delete next[key];
  for (const [from, to] of moves) next[to] = stats[from];
  for (const [key, fingerprint] of upgrades) next[key] = { ...stats[key], fingerprint };
  return { stats: next, report, changed };
}
