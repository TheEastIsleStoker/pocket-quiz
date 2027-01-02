import { makeQuestionKey, parseQuestionKey, MAX_ATTEMPT_LOG } from '../types';
import type { AttemptLogEntry, Bank, BankDependency, QuestionRecord, StatsMap } from '../types';
import type { Data } from './backend';

export type Contents = Omit<Data, 'migration' | 'receipts' | 'lastSavedAt' | 'lastBackupAt'>;

export function namespaceImports(data: Contents, external: BankDependency[], localIds: string[] = []) {
  const taken = new Set([...external.map(d => d.bankId), ...localIds]);
  const changes = new Map<string, string>();
  for (const bank of data.extraBanks) {
    const old = bank.bankId;
    const imported = old.startsWith('import:');
    if (imported && !taken.has(old)) { taken.add(old); continue; }
    const base = imported ? old : `import:${old}`;
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    // History on a shared legacy key cannot be attributed safely to an import.
    if (imported || !taken.has(old)) changes.set(old, id);
    taken.add(id);
    bank.bankId = id;
    for (const q of bank.questions) q.bankId = id;
  }
  if (!changes.size) return false;
  const remap = (id: string) => changes.get(id) ?? id;
  const keyOf = (key: string) => {
    const parsed = parseQuestionKey(key);
    return parsed && changes.has(parsed.bankId) ? makeQuestionKey(remap(parsed.bankId), parsed.questionId) : key;
  };
  for (const [key, record] of Object.entries(data.stats)) {
    const next = keyOf(key);
    if (next === key) continue;
    if (data.stats[next]) throw new Error(`题库记录冲突：${next}`);
    data.stats[next] = record;
    delete data.stats[key];
  }
  for (const e of data.attemptLog) { e.bankId = remap(e.bankId); e.key = keyOf(e.key); }
  const prefs = data.prefs;
  prefs.selectedBankIds = prefs.selectedBankIds?.map(remap) ?? null;
  prefs.selectedScopedCats = prefs.selectedScopedCats.map(keyOf);
  for (const [key, value] of Object.entries(data.sequentialCursors)) {
    let next = keyOf(key);
    if (key.startsWith('[')) {
      const parts = JSON.parse(key);
      if (Array.isArray(parts) && Array.isArray(parts[2])) {
        parts[0] = remap(parts[0]);
        parts[2] = parts[2].map(keyOf).sort();
        next = JSON.stringify(parts);
      }
    }
    if (key === next) continue;
    data.sequentialCursors[next] = Math.max(data.sequentialCursors[next] ?? 0, value);
    delete data.sequentialCursors[key];
  }
  const s = data.activeSession;
  if (s) {
    s.config.bankIds = s.config.bankIds.map(remap);
    s.config.selectedScopedCats = s.config.selectedScopedCats.map(keyOf);
    s.flaggedKeys = s.flaggedKeys.map(keyOf);
    s.poolKeys = s.poolKeys?.map(keyOf);
    for (const it of s.items) { it.key = keyOf(it.key); it.bankId = remap(it.bankId); }
  }
  return true;
}

export function bankDependencies(data: Contents, external: BankDependency[]): BankDependency[] {
  const banks = new Map(external.map(d => [d.bankId, d]));
  for (const { bankId, bankVersion } of data.extraBanks) banks.set(bankId, { bankId, bankVersion, source: 'import' });
  const include = (bankId?: string) => {
    if (bankId && !banks.has(bankId)) banks.set(bankId, { bankId, bankVersion: '', source: 'unknown' });
  };
  for (const key of Object.keys(data.stats)) include(parseQuestionKey(key)?.bankId);
  for (const entry of data.attemptLog) include(entry.bankId);
  data.activeSession?.config.bankIds.forEach(include);
  return [...banks.values()];
}

function mergeRecord(a: QuestionRecord, b: QuestionRecord) {
  const useB = b.lastPracticedAt > a.lastPracticedAt || (b.lastPracticedAt === a.lastPracticedAt && b.attempts > a.attempts);
  const merged = useB ? { ...a, ...b } : { ...b, ...a };
  for (const key of ['attempts', 'rightCount', 'totalWrong', 'graduatedCount', 'favoritedAt'] as const) merged[key] = Math.max(a[key] || 0, b[key] || 0);
  merged.isFavorite = Boolean(a.isFavorite || b.isFavorite);
  if (a.lastPracticedAt === b.lastPracticedAt && a.attempts === b.attempts) {
    merged.manualMastered = Boolean((a.manualMastered && !a.inWrongBook) || (b.manualMastered && !b.inWrongBook));
  }
  const separator = '\n\n---\n\n';
  merged.note = [...new Set([...a.note.split(separator), ...b.note.split(separator)].filter(Boolean))].join(separator);
  return merged;
}

export function mergeLog(entries: AttemptLogEntry[]) {
  const ids = new Set<string>();
  const legacy = new Set<string>();
  const tuples = new Set<string>();
  // Prefer entries with a durable id over legacy copies of the same attempt.
  for (const e of entries) if (e.attemptId) tuples.add(JSON.stringify([e.ts, e.key, e.outcome]));
  return entries.filter(e => {
    if (e.attemptId) {
      if (ids.has(e.attemptId)) return false;
      ids.add(e.attemptId);
    } else {
      const key = JSON.stringify([e.ts, e.key, e.outcome]);
      if (tuples.has(key) || legacy.has(key)) return false;
      legacy.add(key);
    }
    return true;
  }).sort((a, b) => a.ts - b.ts).slice(-MAX_ATTEMPT_LOG);
}

export function mergeContents(local: Contents, backup: Contents): Contents {
  const stats: StatsMap = local.stats;
  for (const [key, next] of Object.entries(backup.stats)) stats[key] = stats[key] ? mergeRecord(stats[key], next) : next;
  const cursors = local.sequentialCursors;
  for (const [key, value] of Object.entries(backup.sequentialCursors)) cursors[key] = Math.max(value, cursors[key] ?? 0);
  // Same-id imports keep the local revision so a live exam never changes underneath the user.
  const banks = new Map<string, Bank>();
  for (const bank of [...backup.extraBanks, ...local.extraBanks]) banks.set(bank.bankId, bank);
  return { stats, prefs: local.prefs, sequentialCursors: cursors, activeSession: local.activeSession,
    attemptLog: mergeLog(local.attemptLog.concat(backup.attemptLog)), extraBanks: [...banks.values()] };
}
