import { makeQuestionKey } from '../types';
import { computeFingerprint } from '../domain/fingerprint';
import type { Bank, DisplayOption, PersistedSession, PersistedSessionItem, Question, QuizSession,
  SequentialCursors, SessionConfig, SessionItem, StatsMap } from '../types';
import { buildExamPaper, sampleRandomQuestions, sampleSequentialQuestions, shuffleQuestionOptions } from '../domain/sampler';
import { getMasteryStatus } from '../domain/spaced-repetition';

export const modeNames = { random: '随机抽题', sequential: '顺序通关', exam: '模拟考场' };
export const keyOf = (q: Question) => makeQuestionKey(q.bankId, q.id);
export const chapterOf = (q: Question) => makeQuestionKey(q.bankId, q.category);

// A submitted exam can still be waiting for proof self-checks. Its clock and picks are frozen.
export type Round = QuizSession & { submittedAt?: number; poolKeys?: string[] };
export type Snapshot = PersistedSession & Pick<Round, 'submittedAt' | 'poolKeys'> & {
  items: (PersistedSessionItem & Partial<Pick<SessionItem, 'autoAddedThisTurn' | 'graduatedThisTurn' | 'streakAfterJudge'>>)[];
};

export function displayOptions(q: Question, shuffle = false): DisplayOption[] {
  if (q.kind === 'proof') return [];
  const options = shuffle ? shuffleQuestionOptions(q) : q.options;
  return options.map((o, i) => ({ displayKey: String.fromCharCode(65 + i), origId: o.id, text: o.text }));
}

export function newItem(question: Question, shuffle: boolean): SessionItem {
  return { question, displayOptions: displayOptions(question, shuffle), selectedOrigIds: [], status: 'unanswered',
    proofFirstPick: null, countedInStats: false, autoAddedThisTurn: false, graduatedThisTurn: false,
    streakAfterJudge: 0, flagged: false };
}

export function deadlineOf(s: Pick<Round, 'createdAt' | 'examDurationMinutes'>) {
  return s.createdAt + (s.examDurationMinutes ?? 60) * 60_000;
}

export function remaining(s: Round, now = Date.now()) {
  return Math.max(0, (s.examDurationMinutes ?? 60) * 60 - Math.floor(((s.submittedAt ?? now) - s.createdAt) / 1000));
}

export function snapshot(s: Round): Snapshot {
  s.updatedAt = Date.now();
  if (s.mode === 'exam') s.examRemainingSeconds = remaining(s, s.updatedAt);
  s.flaggedKeys = s.items.filter(it => it.flagged).map(it => keyOf(it.question));
  return { ...s, version: 2, items: s.items.map(({ question, ...item }) => ({
    ...item, key: keyOf(question), bankId: question.bankId, questionId: question.id,
    fingerprint: computeFingerprint(question),
  })) };
}

export function cursorKey(bankId: string, c: SessionConfig) {
  return JSON.stringify([bankId, c.proofMode, [...c.selectedScopedCats].sort(), [...c.tags].sort(),
    [...c.originTypes].sort(), c.onlyUnseen, c.skipMastered]);
}

export function matches(q: Question, c: SessionConfig) {
  return (c.proofMode === 'mixed' || (c.proofMode === 'only_proof') === (q.kind === 'proof'))
    && (c.selectedScopedCats.includes('all') || c.selectedScopedCats.includes(chapterOf(q)))
    && (c.originTypes.includes('all') || c.originTypes.includes(q.originType))
    && (!c.tags.length || q.tags.some(tag => c.tags.includes(tag)));
}

// orderIndex is local to a bank. Never interleave two banks' question numbers.
export function candidates(banks: Bank[], c: SessionConfig, stats: StatsMap, cursors: SequentialCursors, now = Date.now()) {
  const sequential = c.mode === 'sequential';
  const pool = banks.flatMap(bank => {
    const filtered = bank.questions.filter(q => matches(q, c));
    if (sequential) return sampleSequentialQuestions(filtered, stats, { ...c, nowMs: now }).questions;
    if (c.mode === 'random' && (c.onlyUnseen || c.skipMastered)) {
      return filtered.filter(q => {
        const rec = stats[keyOf(q)];
        if (c.onlyUnseen && rec && rec.attempts > 0) return false;
        if (c.skipMastered) {
          const status = getMasteryStatus(rec, now);
          if (status === 'mastered' || status === 'learning') return false;
        }
        return true;
      });
    }
    return filtered;
  });
  if (!sequential) return pool;
  const rest = pool.filter(q => q.orderIndex >= (cursors[cursorKey(q.bankId, c)] ?? 0));
  return rest.length ? rest : pool;
}

export function draw(pool: Question[], c: SessionConfig, stats: StatsMap) {
  const count = c.tier === 'all' ? pool.length : c.tier;
  if (c.mode === 'sequential') return pool.slice(0, count);
  if (c.mode === 'random') return sampleRandomQuestions(pool, stats, count, c);
  const categoryRatios: Record<string, number> = Object.create(null);
  let proof = 0;
  for (const q of pool) {
    categoryRatios[q.category] = (categoryRatios[q.category] ?? 0) + 1;
    if (q.kind === 'proof') proof++;
  }
  return buildExamPaper({ pool, total: count, categoryRatios, typeRatios: { choice: pool.length - proof, proof } });
}
