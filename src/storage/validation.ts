import { DEFAULT_USER_PREFS, createQuestionRecord, makeQuestionKey, parseQuestionKey } from '../types';
import type { Bank, BankDependency, PersistedSession, UserPrefs } from '../types';
import { normalizeAndValidateBank } from '../domain/bank-normalizer';
import { PayloadError } from './backend';
import type { Key } from './backend';

type Dict = Record<string, unknown>;
export function object(value: unknown): value is Dict {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(v => typeof v === 'string');
}
function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function tier(value: unknown) {
  return value === 'all' || (count(value) && value > 0);
}
const modes = ['random', 'sequential', 'exam'];
const proofModes = ['mixed', 'only_proof', 'no_proof'];
const sources = ['catalog', 'manifest', 'local', 'import', 'unknown'];
const outcomes = ['right', 'wrong', 'dont_know'];
const defaults = createQuestionRecord();

function record(value: unknown): boolean {
  if (!object(value)) return false;
  for (const [key, raw] of Object.entries(value)) {
    if (key === 'fingerprint' && raw !== undefined && typeof raw !== 'string') return false;
    if (key === 'wrongReason' && raw !== '' && raw !== 'auto' && raw !== 'manual') return false;
    if (!Object.hasOwnProperty.call(defaults, key) || key === 'fingerprint') continue;
    const initial = defaults[key as keyof typeof defaults];
    if (typeof raw !== typeof initial) return false;
    if (typeof raw === 'number' && (!Number.isFinite(raw) || raw < 0 || (key !== 'easeFactor' && !count(raw)))) return false;
  }
  return true;
}

const choices: Partial<Record<keyof UserPrefs, string[]>> = {
  theme: ['light', 'warm', 'dark'], fontSize: ['sm', 'md', 'lg'], studyMode: modes, proofMode: proofModes,
};
export function preferences(raw: unknown, legacy = false): UserPrefs {
  const prefs = { ...DEFAULT_USER_PREFS };
  if (raw === undefined) return prefs;
  if (!object(raw)) throw new PayloadError('CORRUPT', 'prefs');
  for (const key of Object.keys(prefs) as (keyof UserPrefs)[]) {
    if (!(key in raw)) continue;
    const value = raw[key];
    const valid = choices[key] ? typeof value === 'string' && choices[key].includes(value)
      : key === 'activeSubject' ? typeof value === 'string'
      : key === 'selectedBankIds' ? value === null || strings(value)
      : key === 'selectedScopedCats' || key === 'selectedOriginTypes' ? strings(value)
      : key === 'selectedTier' || key === 'examTier' ? tier(value)
      : typeof prefs[key] === 'number' ? count(value) && value > 0 : typeof value === 'boolean';
    if (valid) Object.assign(prefs, { [key]: value });
    else if (!legacy) throw new PayloadError('CORRUPT', `prefs.${key}`);
  }
  return prefs;
}

function session(s: unknown): s is PersistedSession {
  if (!object(s)) return false;
  if (s.version !== undefined && s.version !== 2) throw new PayloadError('UNSUPPORTED_VERSION', 'activeSession');
  const c = s.config;
  if (s.version !== 2 || typeof s.id !== 'string' || !s.id || typeof s.title !== 'string' || !object(c)
    || typeof s.mode !== 'string' || !modes.includes(s.mode) || c.mode !== s.mode || !strings(c.bankIds)
    || !strings(c.selectedScopedCats) || !strings(c.originTypes) || !strings(c.tags) || !tier(c.tier)
    || typeof c.proofMode !== 'string' || !proofModes.includes(c.proofMode)
    || !['smartWeight', 'shuffleOptions', 'skipMastered', 'onlyUnseen'].every(k => typeof c[k] === 'boolean')
    || typeof s.finished !== 'boolean' || !strings(s.flaggedKeys) || !count(s.createdAt) || !count(s.updatedAt)
    || (s.poolKeys !== undefined && !strings(s.poolKeys)) || (s.submittedAt !== undefined && !count(s.submittedAt))
    || (s.examDurationMinutes !== undefined && (!count(s.examDurationMinutes) || !s.examDurationMinutes))
    || !Array.isArray(s.items) || !count(s.currentIndex) || s.currentIndex >= Math.max(1, s.items.length)) return false;
  const keys = new Set<string>();
  const bankIds = new Set(c.bankIds);
  return s.items.every(it => {
    if (!object(it) || typeof it.bankId !== 'string' || !bankIds.has(it.bankId) || typeof it.questionId !== 'string'
      || it.key !== makeQuestionKey(it.bankId, it.questionId) || keys.has(it.key)) return false;
    keys.add(it.key);
    return (it.fingerprint === undefined || typeof it.fingerprint === 'string') && strings(it.selectedOrigIds)
      && typeof it.flagged === 'boolean' && typeof it.countedInStats === 'boolean'
      && (it.proofFirstPick === null || it.proofFirstPick === 'know' || it.proofFirstPick === 'dont_know')
      && typeof it.status === 'string' && [...outcomes, 'unanswered', 'verifying'].includes(it.status)
      && Array.isArray(it.displayOptions) && it.displayOptions.every(o => object(o) && typeof o.origId === 'string'
        && typeof o.text === 'string' && typeof o.displayKey === 'string');
  });
}

export function dependencies(raw: unknown): raw is BankDependency[] {
  return Array.isArray(raw) && raw.every(d => object(d) && typeof d.bankId === 'string' && d.bankId
    && typeof d.source === 'string' && sources.includes(d.source) && typeof d.bankVersion === 'string');
}

// Accept both V1 {fileName, bank} rows and normalized V2 imports. Never trust cached questions on restore.
export function importedBank(value: unknown): Bank {
  if (!object(value)) throw new PayloadError('CORRUPT', 'extraBanks');
  const raw = value.rawObject ?? value.bank ?? value;
  const id = value.bankId ?? (object(raw) ? raw.bankId : undefined);
  const file = value.fileName;
  if (typeof id !== 'string' || !id.trim() || (file !== undefined && typeof file !== 'string')) {
    throw new PayloadError('CORRUPT', 'extraBanks.bankId');
  }
  const b = normalizeAndValidateBank(raw, file || `${id}.json`, 'import', id);
  if (typeof value.title === 'string' && value.title !== b.title) {
    b.title = value.title;
    for (const q of b.questions) q.bankTitle = b.title;
  }
  return b;
}

export function validate(key: Key, raw: unknown): void {
  if (raw === undefined) return;
  if (object(raw) && typeof raw.version === 'number' && raw.version > 2) throw new PayloadError('UNSUPPORTED_VERSION', key);
  switch (key) {
    case 'stats': if (object(raw) && Object.values(raw).every(record)) return; break;
    case 'prefs': preferences(raw); return;
    case 'sequentialCursors': if (object(raw) && Object.values(raw).every(count)) return; break;
    case 'attemptLog':
      if (Array.isArray(raw) && raw.every(e => object(e) && count(e.ts) && typeof e.key === 'string'
        && typeof e.bankId === 'string' && e.bankId && parseQuestionKey(e.key)?.bankId === e.bankId
        && typeof e.category === 'string' && strings(e.tags) && typeof e.outcome === 'string' && outcomes.includes(e.outcome)
        && (e.attemptId === undefined || (typeof e.attemptId === 'string' && e.attemptId)))) return;
      break;
    case 'activeSession': if (raw === null || session(raw)) return; break;
    case 'extraBanks':
      if (Array.isArray(raw) && raw.every(b => object(b) && typeof b.bankId === 'string' && b.bankId.trim()
        && Array.isArray(b.questions)) && new Set(raw.map(b => b.bankId)).size === raw.length) return;
      break;
    case 'migration':
      if (object(raw) && raw.v1StatsMigrated === true && raw.v1PrefsMigrated === true
        && raw.v1ExtraBanksMigrated === true && count(raw.completedAt)) return;
      break;
    case 'receipts': if (strings(raw)) return; break;
    case 'lastSavedAt': case 'lastBackupAt': if (count(raw)) return; break;
  }
  throw new PayloadError('CORRUPT', key);
}
