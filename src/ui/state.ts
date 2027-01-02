import { DEFAULT_USER_PREFS, MAX_ATTEMPT_LOG, createQuestionRecord, parseQuestionKey } from '../types';
import type { AttemptLogEntry, AttemptOutcome, Bank, BankManifest, BankManifestEntry, BankSource, NameCount,
  Question, QuestionRecord, SequentialCursors, SessionConfig, SessionItem, StatsMap, StudyMode, UserPrefs,
  StorageHealth, RestoreMode, BankDependency } from '../types';
import { createStorageAdapter } from '../storage/storage-adapter';
import type { BackupContents, CommittedAttempt, StorageAdapter, StorageEnv } from '../storage/storage-adapter';
import { disambiguateDuplicateBanks, normalizeAndValidateBank } from '../domain/bank-normalizer';
import { reconcileBankStats, computeFingerprint } from '../domain/fingerprint';
import { applyAttempt, getMasteryStatus } from '../domain/spaced-repetition';
import { judgeChoiceQuestion, judgeProofQuestion } from '../domain/judge';
import { candidates, cursorKey, deadlineOf, displayOptions, draw, keyOf, modeNames, newItem, snapshot } from './round';
import type { Round, Snapshot } from './round';
import { confirmDialog } from './modals';
import { toast } from './toast';

interface CatalogItem { fileName: string; bank: unknown }
declare global {
  interface Window {
    __PORTABLE_QUIZ_MANIFEST__?: BankManifest;
    __PORTABLE_QUIZ_LOCAL_MANIFEST__?: BankManifest;
    __PORTABLE_QUIZ_CATALOG__?: CatalogItem[];
    __PQ_REGISTER_BANK__?: (fileName: string, bank: unknown) => void;
  }
}

function loadScript(src: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = () => { script.remove(); resolve(); };
    script.onerror = () => { script.remove(); reject(new Error(`无法读取 ${src}，请刷新题库目录。`)); };
    document.head.append(script);
  });
}

export function counts(names: string[]): NameCount[] {
  const totals = new Map<string, number>();
  for (const name of names) totals.set(name, (totals.get(name) ?? 0) + 1);
  return Array.from(totals, ([name, count]) => ({ name, count }));
}

function metadata(bank: Bank): BankManifestEntry {
  const { bankId, source, subject, fileName, title, description, bankVersion, questions } = bank;
  const totalCount = questions.length;
  const proofCount = questions.filter(q => q.kind === 'proof').length;
  return { bankId, source, subject, fileName, title, description, bankVersion, chunkFile: '', totalCount, proofCount,
    choiceCount: totalCount - proofCount, issuesCount: bank.issues.length,
    categories: counts(questions.map(q => q.category)), originTypes: counts(questions.map(q => q.originType)),
    tags: counts(questions.flatMap(q => q.tags)) };
}

export function isOrphanKey(key: string) {
  return !!parseQuestionKey(key)?.questionId.startsWith('~orphan:');
}

export const ALL_SUBJECTS = '__all__';
export const RESERVED_SUBJECTS = ['大学化学'] as const;

export function subjectOfEntry(entry: Pick<BankManifestEntry, 'subject' | 'fileName'>): string {
  const name = entry.subject.trim() || entry.fileName.split('/').slice(0, -1)[0];
  return name && name !== ALL_SUBJECTS ? name : '默认学科';
}

interface Subject { name: string; count: number; bankIds: string[]; reserved: boolean }

type View = 'home' | 'browse' | 'wrongbook' | 'quiz' | 'summary' | 'review';
type BookChange = { record: QuestionRecord; previous: QuestionRecord; key: string; sessionId?: string };

function withoutWrongBook(record: QuestionRecord): QuestionRecord {
  return { ...record, inWrongBook: false, wrongReason: '', addedAt: 0, wrongStreak: 0, wbRightStreak: 0 };
}

interface Expectation {
  fileName: string;
  bankId: string;
  rawBankId: string;
  source: BankSource;
  generation: number;
  value?: unknown;
}

export class AppState {
  readonly storage: StorageAdapter;
  readonly entries = new Map<string, BankManifestEntry>();
  readonly banks = new Map<string, Bank>();
  private pending = new Map<string, Promise<Bank>>();
  private expectations = new Map<symbol, Expectation>();
  private rawBankIds = new Map<string, string>();
  private questions = new Map<string, Question>();
  private loadingGeneration = 0;
  private navGeneration = 0;
  private configRevision = 0;
  private batchMigration?: { changed: boolean };
  private resuming = false;
  private pendingSettlement?: { sessionId: string; attempts: CommittedAttempt[] };
  prefs: UserPrefs = { ...DEFAULT_USER_PREFS };
  stats: StatsMap = Object.create(null);
  log: AttemptLogEntry[] = [];
  cursors: SequentialCursors = Object.create(null);
  tags: string[] = [];
  browseInitialLevel = '';
  session: Round | null = null;
  savedSession: Snapshot | null = null;
  view: View = 'home';
  statsRevision = 0;
  private launching = false;

  constructor(readonly refresh: () => void, readonly updateHeader: () => void, env?: StorageEnv) {
    this.storage = createStorageAdapter(env);
  }

  async init() {
    window.__PQ_REGISTER_BANK__ = (fileName, bank) => this.registerBank(fileName, bank);
    const needsCatalog = () => {
      const manifest = window.__PORTABLE_QUIZ_MANIFEST__;
      const localManifest = window.__PORTABLE_QUIZ_LOCAL_MANIFEST__;
      return !!window.__PORTABLE_QUIZ_CATALOG__ ? false
        : (!manifest && !localManifest) || !!manifest?.banks.some(entry => !entry.chunkFile)
          || !!localManifest?.banks.some(entry => !entry.chunkFile);
    };
    if (needsCatalog()) {
      try { await loadScript('./banks/_catalog.js'); }
      catch (error) { toast(String(error)); }
    }
    this.storage.setBankDependencies(this.preloadedDependencies());
    try { await this.storage.migrateV1ToV2(); }
    catch (error) { toast(`旧版数据迁移失败：${error}`); }
    await this.readStorage();
    const notice = this.storage.takeBootstrapNotice();
    if (notice) toast(notice);
    const warning = this.storage.takeBootstrapWarning();
    if (warning) toast(warning);
  }

  private registerBank(fileName: string, bank: unknown) {
    for (const expectation of this.expectations.values()) {
      if (expectation.generation === this.loadingGeneration && expectation.fileName === fileName) {
        expectation.value = bank;
        return;
      }
    }
  }

  private allocateId(rawId: string, used: Set<string>, prefix = '') {
    const base = `${prefix}${rawId}`;
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    return id;
  }

  private preloadedDependencies(): BankDependency[] {
    const dependencies: BankDependency[] = [];
    const add = (entry: BankManifestEntry, source: BankSource, prefix = '') => dependencies.push({
      bankId: `${prefix}${entry.bankId}`, source, bankVersion: entry.bankVersion ?? '',
    });
    for (const entry of window.__PORTABLE_QUIZ_MANIFEST__?.banks ?? []) add(entry, 'manifest');
    for (const entry of window.__PORTABLE_QUIZ_LOCAL_MANIFEST__?.banks ?? []) add(entry, 'local', 'local:');
    if (!window.__PORTABLE_QUIZ_MANIFEST__) {
      for (const item of window.__PORTABLE_QUIZ_CATALOG__ ?? []) {
        const bank = item.bank as { bankId?: unknown; bankVersion?: unknown } | null;
        if (bank && typeof bank === 'object') dependencies.push({
          bankId: String(bank.bankId ?? item.fileName), source: 'catalog', bankVersion: String(bank.bankVersion ?? ''),
        });
      }
    }
    return dependencies;
  }

  private async readStorage() {
    const data = await this.storage.loadData();
    this.stats = data.stats;
    this.prefs = data.prefs;
    this.log = data.attemptLog;
    this.cursors = data.sequentialCursors;
    this.savedSession = data.activeSession?.items.length && !data.activeSession.finished ? data.activeSession as Snapshot : null;
    this.session = null;
    this.loadingGeneration++;
    this.expectations.clear();
    this.entries.clear();
    this.banks.clear();
    this.questions.clear();
    this.pending.clear();
    this.rawBankIds.clear();
    this.batchMigration = { changed: false };
    try {
      const manifest = window.__PORTABLE_QUIZ_MANIFEST__;
      const localManifest = window.__PORTABLE_QUIZ_LOCAL_MANIFEST__;
      const catalog = window.__PORTABLE_QUIZ_CATALOG__ ?? [];
      const used = new Set<string>();
      const embedded: Bank[] = [];
      const unresolved: string[] = [];
      const addManifest = (entries: BankManifestEntry[], source: 'manifest' | 'local', prefix: string) => {
        for (const entry of entries) {
          const rawId = String(entry.bankId);
          const id = this.allocateId(rawId, used, prefix);
          this.rawBankIds.set(id, rawId);
          const stored: BankManifestEntry = { ...entry, bankId: id, source };
          this.entries.set(id, stored);
          if (entry.chunkFile) continue;
          const item = catalog.find(({ bank }) => bank && typeof bank === 'object'
            && 'bankId' in bank && bank.bankId === rawId)
            ?? catalog.find(c => c.fileName === entry.fileName);
          if (!item) {
            unresolved.push(entry.fileName || rawId);
            this.entries.delete(id);
            this.rawBankIds.delete(id);
            continue;
          }
          embedded.push(normalizeAndValidateBank(item.bank, item.fileName, source === 'local' ? 'local' : 'catalog', id));
        }
      };
      if (manifest) addManifest(manifest.banks, 'manifest', '');
      if (localManifest) addManifest(localManifest.banks, 'local', 'local:');
      if (!manifest && !localManifest) {
        for (const { bank, fileName } of catalog) embedded.push(normalizeAndValidateBank(bank, fileName, 'catalog'));
        for (const bank of disambiguateDuplicateBanks(embedded)) this.cache(bank);
      } else {
        for (const bank of embedded) this.cache(bank);
      }
      if (unresolved.length) toast(`缺少 _catalog.js，未能载入 ${unresolved.length} 套内嵌题库：${unresolved.slice(0, 3).join('、')}`);
      for (const bank of data.extraBanks) this.cache(this.imported(bank));
      this.storage.setBankDependencies(this.dependencies());
      const selected = this.prefs.selectedBankIds;
      let inferred = '';
      if (!this.prefs.activeSubject && selected?.length) {
        for (const id of selected) {
          const entry = this.entries.get(id);
          if (!entry) continue;
          const name = subjectOfEntry(entry);
          if (inferred && inferred !== name) {
            inferred = ALL_SUBJECTS;
            break;
          }
          inferred = name;
        }
      }
      if (inferred) this.prefs.activeSubject = inferred;
      else this.tags = [];
      const scope = inferred ? null : this.subjectBankIds();
      // An empty selection marks a reserved workspace until its first manifest arrives.
      if (scope?.length && selected && !scope.some(id => selected.includes(id))) {
        if (this.currentSubject !== ALL_SUBJECTS) this.resetFilters(scope);
        else if (selected.length) this.resetFilters(null);
      }
    } finally {
      const migration = this.batchMigration;
      this.batchMigration = undefined;
      if (migration?.changed) this.persist(this.storage.saveStats(this.stats));
    }
    this.go('home');
    if (this.savedSession?.submittedAt !== undefined) await this.resume();
  }

  private dependencies(): BankDependency[] {
    return [...this.entries.values()].filter(e => e.source !== 'import').map(entry => ({
      bankId: entry.bankId, source: entry.source ?? (entry.chunkFile ? 'manifest' : 'catalog'), bankVersion: entry.bankVersion,
    }));
  }

  private liveContents(): BackupContents {
    return {
      stats: this.stats,
      prefs: this.prefs,
      attemptLog: this.log,
      sequentialCursors: this.cursors,
      activeSession: this.savedSession,
      extraBanks: [...this.banks.values()].filter(bank => bank.source === 'import'),
    };
  }

  get subjects(): Subject[] {
    const groups = new Map<string, Subject>();
    for (const entry of this.entries.values()) {
      const name = subjectOfEntry(entry);
      let group = groups.get(name);
      if (!group) {
        group = { name, count: 0, bankIds: [], reserved: false };
        groups.set(name, group);
      }
      group.count += entry.totalCount;
      group.bankIds.push(entry.bankId);
    }
    for (const name of RESERVED_SUBJECTS) {
      if (!groups.has(name)) groups.set(name, { name, count: 0, bankIds: [], reserved: true });
    }
    return [...groups.values()];
  }

  get currentSubject(): string {
    const { activeSubject } = this.prefs;
    const subjects = this.subjects;
    if (activeSubject === ALL_SUBJECTS) {
      const first = subjects.find(s => !s.reserved);
      return subjects.some(s => !s.reserved && s !== first) ? ALL_SUBJECTS : first?.name ?? '';
    }
    return subjects.some(s => s.name === activeSubject) ? activeSubject : subjects.find(s => !s.reserved)?.name ?? '';
  }

  subjectBankIds(subject = this.currentSubject): string[] {
    if (!subject || subject === ALL_SUBJECTS) return [...this.entries.keys()];
    return this.subjects.find(s => s.name === subject)?.bankIds ?? [];
  }

  setSubject(subject: string) {
    if (subject === this.currentSubject) return;
    this.prefs.activeSubject = subject;
    this.resetFilters(subject === ALL_SUBJECTS ? null : this.subjectBankIds(subject));
    this.touchConfig();
    this.navGeneration++;
  }

  get selectedIds() {
    const subject = this.currentSubject;
    const ids = this.subjectBankIds(subject);
    const selected = this.prefs.selectedBankIds;
    if (!selected || !ids.length) return ids;
    const matches = ids.filter(id => selected.includes(id));
    return matches.length || subject === ALL_SUBJECTS ? matches : ids;
  }

  resetFilters(ids: string[] | null) {
    this.prefs.selectedBankIds = ids;
    this.prefs.selectedScopedCats = ['all'];
    this.prefs.selectedOriginTypes = ['all'];
    this.tags = [];
  }

  touchConfig() { this.configRevision++; }

  clearSequentialCursors() {
    const keys = this.selectedIds.map(id => cursorKey(id, this.config()));
    for (const key of keys) delete this.cursors[key];
    void this.persist(this.storage.saveSequentialCursors(this.cursors));
    this.refresh();
  }

  private imported(bank: Bank) {
    const normalized = normalizeAndValidateBank(bank.rawObject ?? bank, bank.fileName, 'import', bank.bankId);
    if (typeof bank.title === 'string' && bank.title !== normalized.title) {
      normalized.title = bank.title;
      for (const q of normalized.questions) q.bankTitle = bank.title;
    }
    return normalized;
  }

  private cache(bank: Bank, batch = this.batchMigration) {
    const old = this.banks.get(bank.bankId);
    if (old) for (const q of old.questions) this.questions.delete(keyOf(q));
    if (!this.entries.has(bank.bankId)) this.entries.set(bank.bankId, metadata(bank));
    this.banks.set(bank.bankId, bank);
    for (const q of bank.questions) this.questions.set(keyOf(q), q);
    const { stats, changed } = reconcileBankStats(bank, this.stats);
    if (changed) {
      this.stats = stats;
      this.statsRevision++;
      if (batch) batch.changed = true;
      else this.persist(this.storage.saveStats(stats));
    }
    return bank;
  }

  private async loadChunk(entry: BankManifestEntry, batch: { changed: boolean }) {
    const { bankId, fileName, chunkFile } = entry;
    const token = Symbol(fileName);
    const generation = this.loadingGeneration;
    const expectation: Expectation = {
      fileName, bankId, rawBankId: this.rawBankIds.get(bankId) ?? bankId,
      source: entry.source ?? 'manifest', generation,
    };
    this.expectations.set(token, expectation);
    try {
      await loadScript(`./banks/${chunkFile}`);
      if (generation !== this.loadingGeneration || this.entries.get(bankId) !== entry) {
        throw new Error(`题库清单已变化：${fileName}，请重新加载。`);
      }
      const raw = expectation.value;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`题库分片未注册或内容非法：${fileName}`);
      if ('bankId' in raw && typeof raw.bankId === 'string' && raw.bankId && raw.bankId !== expectation.rawBankId) {
        throw new Error(`题库分片身份不匹配：${fileName}（期望 ${expectation.rawBankId}）`);
      }
      return this.cache(normalizeAndValidateBank(raw, fileName, expectation.source, bankId), batch);
    } finally {
      this.expectations.delete(token);
    }
  }

  async ensureBanksLoaded(bankIds: string[]) {
    const ids = [...new Set(bankIds)];
    const todo: Array<Bank | Promise<Bank>> = [];
    // Validate the whole batch before starting any script. A missing bank must not strand others.
    for (const id of ids) {
      const cached = this.banks.get(id) ?? this.pending.get(id);
      if (cached) { todo.push(cached); continue; }
      const entry = this.entries.get(id);
      if (!entry) throw new Error(`缺少题库：${id}，请先导入。`);
    }
    const batch = { changed: false };
    for (const id of ids) {
      if (this.banks.has(id) || this.pending.has(id)) continue;
      const entry = this.entries.get(id)!;
      const loading = this.loadChunk(entry, batch).finally(() => {
        if (this.pending.get(id) === loading) this.pending.delete(id);
      });
      this.pending.set(id, loading);
      todo.push(loading);
    }
    try {
      return await Promise.all(todo);
    } finally {
      if (batch.changed) {
        this.persist(this.storage.saveStats(this.stats));
        this.updateHeader();
        if (this.view === 'home' && !this.launching && !this.resuming) this.refresh();
      }
    }
  }

  async addBanks(banks: Bank[]) {
    const used = new Set(this.entries.keys());
    const prepared: Bank[] = [];
    for (const bank of banks) {
      const rawId = bank.bankId.startsWith('import:') ? bank.bankId.slice(7) : bank.bankId;
      const id = this.allocateId(rawId, used, 'import:');
      if (id !== bank.bankId) {
        const collision = bank.bankId.startsWith('import:');
        bank.bankId = id;
        if (collision) bank.title = bank.title.includes(`(${id})`) ? bank.title : `${bank.baseTitle || bank.title} (${id})`;
        for (const q of bank.questions) { q.bankId = id; q.bankTitle = bank.title; }
      }
      bank.source = 'import';
      prepared.push(bank);
    }
    const subject = this.currentSubject;
    const reserved = RESERVED_SUBJECTS.some(name => name === subject) && !this.subjectBankIds(subject).length;
    const selectedBankIds: string[] | null = reserved ? [] : null;
    let inScope = false;
    for (const bank of prepared) {
      if (subject !== ALL_SUBJECTS && subjectOfEntry(bank) !== subject) continue;
      inScope = true;
      if (!selectedBankIds) break;
      selectedBankIds.push(bank.bankId);
    }
    const nextPrefs: UserPrefs = inScope ? { ...this.prefs, selectedBankIds, selectedScopedCats: ['all'],
      selectedOriginTypes: ['all'] } : this.prefs;
    await this.storage.saveExtraBanks(prepared, nextPrefs);
    if (inScope) {
      this.prefs = nextPrefs;
      this.tags = [];
    }
    this.batchMigration = { changed: false };
    try {
      for (const bank of prepared) this.cache(bank);
    } finally {
      const migration = this.batchMigration;
      this.batchMigration = undefined;
      if (migration?.changed) this.persist(this.storage.saveStats(this.stats));
    }
    this.storage.setBankDependencies(this.dependencies());
    this.go('home');
  }

  async restore(data: unknown, mode: RestoreMode = 'replace') {
    const result = await this.storage.importBackup(data, { mode });
    if (!result.ok) throw new Error(result.error);
    await this.readStorage();
    const missing = result.missingBankDependencies.length
      ? `；缺少 ${result.missingBankDependencies.length} 套依赖题库：${result.missingBankDependencies.map(d => d.bankId).join('、')}` : '';
    toast(`已恢复 ${result.restoredStats} 条记录、${result.restoredAttempts} 次作答${missing}`);
  }

  async resetStats() {
    await this.storage.resetProgress();
    this.stats = Object.create(null);
    this.cursors = Object.create(null);
    this.log = [];
    this.statsRevision++;
    this.discardMemory();
    this.updateHeader();
    this.go('home');
  }

  private persist(operation: Promise<unknown>) {
    return operation.then(() => true, error => { toast(String(error)); return false; });
  }

  savePrefs() {
    this.updateHeader();
    return this.persist(this.storage.savePrefs(this.prefs));
  }

  go(view: View) {
    this.navGeneration++;
    this.view = view;
    this.refresh();
    window.scrollTo(0, 0);
  }

  openBrowse(initialLevel = '') {
    this.browseInitialLevel = initialLevel;
    this.go('browse');
  }

  config(): SessionConfig {
    const p = this.prefs;
    const isRandom = p.studyMode === 'random';
    const bankIds = this.selectedIds;
    const proofMode = p.proofMode === 'only_proof' && bankIds.every(id => !this.entries.get(id)!.proofCount)
      ? 'no_proof' : p.proofMode;
    return { mode: p.studyMode, bankIds, selectedScopedCats: p.selectedScopedCats,
      originTypes: p.selectedOriginTypes, tags: this.tags, tier: p.studyMode === 'exam' ? p.examTier : p.selectedTier,
      smartWeight: p.smartWeight, shuffleOptions: p.shuffleOptions, proofMode,
      skipMastered: isRandom ? p.randomSkipMastered : p.sequentialSkipMastered,
      onlyUnseen: isRandom ? p.randomOnlyUnseen : p.sequentialOnlyUnseen,
      durationMinutes: p.examDurationMinutes, examTier: p.examTier };
  }

  drill(pool: Question[], title: string, mode: StudyMode = 'random', tier: SessionConfig['tier'] = 'all') {
    return this.start({ ...this.config(), mode, title, tier, bankIds: [...new Set(pool.map(q => q.bankId))] }, pool);
  }

  async start(config = this.config(), direct?: Question[]) {
    if (this.launching) return;
    this.launching = true;
    const nav = this.navGeneration;
    const view = this.view;
    const revision = this.configRevision;
    const stale = () => nav !== this.navGeneration || view !== this.view || (direct === undefined && revision !== this.configRevision);
    try {
      const banks = await this.ensureBanksLoaded(config.bankIds);
      if (stale()) return;
      const pool = direct ?? candidates(banks, config, this.stats, this.cursors);
      if (!pool.length) return toast('当前范围没有可练习的题目，请调整筛选。');
      if (this.savedSession) {
        const saved = this.savedSession;
        const bye = saved.submittedAt !== undefined
          ? '已交卷的考试必须先完成自评结算，不能直接开始新一轮。'
          : '将替换未完成的答题进度，已结算的学习记录会保留。';
        if (!await confirmDialog('开始新一轮？', bye)) return;
        if (stale() || this.savedSession !== saved) return;
      }
      const now = Date.now();
      if (!direct && config.mode === 'sequential' && pool[0].orderIndex < (this.cursors[cursorKey(pool[0].bankId, config)] ?? 0)) {
        for (const id of config.bankIds) delete this.cursors[cursorKey(id, config)];
        await this.persist(this.storage.saveSequentialCursors(this.cursors));
      }
      this.session = { id: String(now), mode: config.mode, title: config.title ?? modeNames[config.mode], config,
        createdAt: now, updatedAt: now, finished: false, currentIndex: 0, flaggedKeys: [],
        examDurationMinutes: config.mode === 'exam' ? config.durationMinutes : undefined,
        poolKeys: direct?.map(keyOf), items: draw(pool, config, this.stats).map(q => newItem(q, config.shuffleOptions)) };
      await this.saveSession();
      this.go('quiz');
    } finally { this.launching = false; }
  }

  private question(key: string) {
    const q = this.questions.get(key);
    if (!q) throw new Error(`题库已变更，找不到题目 ${parseQuestionKey(key)?.questionId ?? key}`);
    return q;
  }

  repeat(s: Round) {
    return this.start(s.config, s.poolKeys?.map(key => this.question(key)));
  }

  async resume() {
    const saved = this.savedSession;
    if (!saved) return;
    const nav = this.navGeneration;
    const view = this.view;
    this.resuming = true;
    try {
      await this.ensureBanksLoaded(saved.config.bankIds);
      if (nav !== this.navGeneration || this.view !== view || this.savedSession !== saved) return;
      let incompatible = '';
      const items: SessionItem[] = [];
      for (const savedItem of saved.items) {
        const question = this.questions.get(savedItem.key);
        if (!question) { incompatible = `缺少题目 ${savedItem.questionId}`; break; }
        const fingerprint = computeFingerprint(question);
        if (savedItem.fingerprint && savedItem.fingerprint !== fingerprint) {
          incompatible = `${savedItem.questionId} 的内容已更新`; break;
        }
        let mapped = savedItem.displayOptions;
        if (question.kind === 'choice') {
          if (!mapped.length) mapped = displayOptions(question, false);
          const current = new Map(question.options.map(o => [o.id, o.text]));
          if (mapped.some(o => !current.has(o.origId) || current.get(o.origId) !== o.text)
            || savedItem.selectedOrigIds.some(id => !current.has(id))) {
            incompatible = `${savedItem.questionId} 的选项与存档不匹配`; break;
          }
        } else if (mapped.length) { incompatible = `${savedItem.questionId} 的题型已变化`; break; }
        items.push({ ...newItem(question, false), ...savedItem, question, displayOptions: mapped });
      }
      if (incompatible) {
        toast(`无法继续本轮：${incompatible}。请放弃本轮后重新开始。`);
        return;
      }
      this.session = { ...saved, version: 2, items } as Round;
      if (this.session.mode === 'exam' && this.session.submittedAt === undefined) {
        if (Date.now() >= deadlineOf(this.session)) { await this.submitExam(); return; }
        this.go('quiz');
        return;
      }
      if (this.session.mode === 'exam' && this.session.submittedAt !== undefined) {
        const verifying = this.session.items.findIndex(it => it.status === 'verifying');
        if (verifying >= 0) {
          this.session.currentIndex = verifying;
          this.go('quiz');
          return;
        }
        await this.finish();
        return;
      }
      this.go('quiz');
    } finally { this.resuming = false; }
  }

  private discardMemory() {
    this.session = null;
    this.savedSession = null;
  }

  async discard() {
    const saved = this.savedSession;
    if (saved?.submittedAt !== undefined) { await this.forfeit(); return; }
    const ok = await this.persist(this.storage.saveActiveSession(null));
    if (ok) this.discardMemory();
  }

  async forfeit() {
    const saved = this.savedSession;
    if (!saved) return;
    if (saved.mode !== 'exam' || saved.submittedAt === undefined) { await this.discard(); return; }
    await this.ensureBanksLoaded(saved.config.bankIds);
    if (this.savedSession !== saved) return;
    if (!this.session || this.session.id !== saved.id) {
      const items = saved.items.map(it => {
        const question = this.question(it.key);
        return { ...newItem(question, false), ...it, question };
      });
      this.session = { ...saved, version: 2, items } as Round;
    }
    const s = this.session!;
    for (const item of s.items) {
      if (item.status === 'verifying') item.status = 'dont_know';
    }
    await this.finish();
  }

  saveSession() {
    if (!this.session || this.session.finished) return Promise.resolve(true);
    this.savedSession = snapshot(this.session);
    return this.persist(this.storage.saveActiveSession(this.savedSession));
  }

  goTo(index: number, persist = true) {
    const s = this.session;
    if (!s || index < 0 || index >= s.items.length) return;
    s.currentIndex = index;
    if (!s.finished && persist) void this.saveSession();
    this.refresh();
    window.scrollTo(0, 0);
  }

  private record(q: Question) {
    const key = keyOf(q);
    const fingerprint = computeFingerprint(q);
    const record = this.stats[key] ??= createQuestionRecord({ fingerprint });
    if (!record.fingerprint) record.fingerprint = fingerprint;
    return record;
  }

  note(q: Question, text: string) {
    this.record(q).note = text;
    void this.persist(this.storage.saveStats(this.stats));
  }

  private offerUndo(message: string, changes: BookChange[]) {
    toast(message, () => {
      let restored = 0;
      for (const { key, record, previous, sessionId } of changes) {
        if (this.stats[key] !== record || record.inWrongBook) continue;
        restored++;
        // Keep an automatic graduation's answer and new schedule, and any newer notes or favorites.
        if (!sessionId) record.manualMastered = previous.manualMastered;
        const { inWrongBook, wrongReason, addedAt, wrongStreak, wbRightStreak, graduatedCount } = previous;
        Object.assign(record, { inWrongBook, wrongReason, addedAt, wrongStreak, wbRightStreak, graduatedCount });
        const active = this.session;
        if (active && active.id === sessionId) {
          const item = active.items.find(entry => keyOf(entry.question) === key);
          if (item) item.graduatedThisTurn = false;
        }
      }
      if (restored === 0) return;
      void this.persist(this.storage.saveStats(this.stats));
      if (this.session && !this.session.finished) void this.saveSession();
      this.refresh();
    });
  }

  addWrong(q: Question) {
    const record = this.record(q);
    this.stats[keyOf(q)] = { ...record, manualMastered: false, inWrongBook: true, wrongReason: 'manual', addedAt: Date.now(), wbRightStreak: 0 };
    void this.persist(this.storage.saveStats(this.stats));
    this.updateHeader();
  }

  toggleFavorite(q: Question): boolean {
    const record = this.record(q);
    const next = !record.isFavorite;
    record.isFavorite = next;
    record.favoritedAt = next ? Date.now() : 0;
    void this.persist(this.storage.saveStats(this.stats));
    this.updateHeader();
    return next;
  }

  toggleMastered(q: Question): boolean {
    const key = keyOf(q);
    const previous = this.record(q);
    const wasMastered = getMasteryStatus(previous, Date.now()) === 'mastered';
    const next = previous.inWrongBook ? withoutWrongBook(previous) : { ...previous };
    next.manualMastered = !wasMastered;
    if (wasMastered && next.rightStreak >= 3) next.rightStreak = 0;
    this.stats[key] = next;
    this.statsRevision++;
    void this.persist(this.storage.saveStats(this.stats));
    this.updateHeader();
    if (previous.inWrongBook) this.offerUndo('已标为已掌握并移出错题本', [{ previous, record: next, key }]);
    return !wasMastered;
  }

  removeWrong(keys: string[], undo = true) {
    const changes: BookChange[] = [];
    for (const key of keys) {
      const previous = this.stats[key];
      if (!previous?.inWrongBook) continue;
      const record = withoutWrongBook(previous);
      this.stats[key] = record;
      if (undo) changes.push({ previous, record, key });
    }
    void this.persist(this.storage.saveStats(this.stats));
    this.updateHeader();
    if (changes.length) this.offerUndo('已移出错题本', changes);
  }

  private attempt(s: Round, item: SessionItem, outcome: AttemptOutcome, graduates: BookChange[]): CommittedAttempt | null {
    if (item.countedInStats) return null;
    const q = item.question;
    const key = keyOf(q);
    const ts = Date.now();
    const result = applyAttempt(this.record(q), outcome, ts);
    const { record, previous, graduatedThisTurn, autoAddedThisTurn } = result;
    record.fingerprint = computeFingerprint(q);
    this.stats[key] = record;
    Object.assign(item, { status: outcome, countedInStats: true, graduatedThisTurn, autoAddedThisTurn,
      streakAfterJudge: record.wrongStreak });
    const entry: CommittedAttempt = {
      attemptId: `${s.id}:${key}`, ts, key, bankId: q.bankId, category: q.category, tags: q.tags, outcome,
      fingerprint: record.fingerprint,
    };
    this.log.push(entry);
    if (this.log.length > MAX_ATTEMPT_LOG) this.log.splice(0, this.log.length - MAX_ATTEMPT_LOG);
    if (graduates && graduatedThisTurn) graduates.push({ key, record, previous, sessionId: s.id });
    return entry;
  }

  answer(item: SessionItem, outcome: AttemptOutcome) {
    const s = this.session;
    if (!s || s.mode === 'exam') return;
    const graduates: BookChange[] = [];
    const attempt = this.attempt(s, item, outcome, graduates);
    if (!attempt) return;
    const cursors: SequentialCursors = Object.create(null);
    if (s.mode === 'sequential' && !s.poolKeys) {
      // Jumping ahead on the answer sheet must not skip earlier unanswered questions.
      for (const entry of s.items) {
        if (!entry.countedInStats) break;
        const key = cursorKey(entry.question.bankId, s.config);
        this.cursors[key] = entry.question.orderIndex + 1;
        cursors[key] = this.cursors[key];
      }
    }
    this.savedSession = snapshot(s);
    void this.persist(this.storage.commitAnswer({ attempt, activeSession: this.savedSession, sequentialCursors: cursors }));
    this.updateHeader();
    if (graduates.length) this.offerUndo('连续答对 2 次，已从错题本毕业', graduates);
    else if (item.autoAddedThisTurn) toast('已自动加入错题本');
  }

  async submitExam() {
    const s = this.session;
    if (!s || s.mode !== 'exam' || s.finished || s.submittedAt !== undefined) return;
    const now = Date.now();
    s.submittedAt = Math.min(now, deadlineOf(s));
    for (const item of s.items) {
      if (item.question.kind === 'choice') item.status = judgeChoiceQuestion(item.question, item.selectedOrigIds).outcome;
      else if (item.proofFirstPick === 'know') item.status = 'verifying';
    }
    const verifying = s.items.findIndex(item => item.status === 'verifying');
    if (verifying >= 0) {
      s.currentIndex = verifying;
      await this.saveSession();
      this.go('quiz');
      return;
    }
    await this.finish();
  }

  verifyProof(item: SessionItem, correct: boolean) {
    if (item.question.kind !== 'proof') return;
    const s = this.session;
    if (!s) return;
    if (s.mode === 'exam') {
      if (s.submittedAt === undefined) return;
      item.status = judgeProofQuestion(item.question, correct).outcome;
      const verifying = s.items.findIndex(entry => entry.status === 'verifying');
      if (verifying >= 0) {
        s.currentIndex = verifying;
        void this.saveSession();
        this.go('quiz');
      } else void this.finish();
      return;
    }
    this.answer(item, judgeProofQuestion(item.question, correct).outcome);
  }

  async finish() {
    const s = this.session;
    if (!s) return;
    if (s.finished) {
      if (s.mode !== 'exam' || !this.savedSession || this.pendingSettlement?.sessionId !== s.id) return;
      const retried = await this.persist(this.storage.commitExamSettlement({
        attempts: this.pendingSettlement.attempts, activeSession: null,
      }));
      if (retried) { this.savedSession = null; this.pendingSettlement = undefined; }
      this.go('summary');
      return;
    }
    const graduates: BookChange[] = [];
    let checkpointCleared = false;
    if (s.mode === 'exam') {
      if (s.submittedAt === undefined) { await this.submitExam(); return; }
      const attempts: CommittedAttempt[] = [];
      for (const item of s.items) {
        const status = item.status;
        const result = this.attempt(s, item, status === 'right' || status === 'wrong' ? status : 'dont_know', graduates);
        if (result) attempts.push(result);
        if (status === 'unanswered') item.status = 'unanswered';
      }
      s.finished = true;
      s.updatedAt = s.submittedAt;
      this.pendingSettlement = { sessionId: s.id, attempts };
      checkpointCleared = await this.persist(this.storage.commitExamSettlement({ attempts, activeSession: null }));
      if (checkpointCleared) this.pendingSettlement = undefined;
    } else {
      s.finished = true;
      s.updatedAt = Date.now();
      checkpointCleared = await this.persist(this.storage.saveActiveSession(null));
    }
    if (checkpointCleared) this.savedSession = null;
    this.statsRevision++;
    this.go('summary');
    if (graduates.length) this.offerUndo(`${graduates.length} 题已从错题本毕业`, graduates);
  }

  async exportBackup() {
    const backup = await this.storage.exportBackup(this.liveContents());
    await this.persist(this.storage.recordBackup());
    return backup;
  }

  /** 本地硬盘服务降级后点击「重试连接」：仅在磁盘版本未变时把当前内存进度重新落盘。 */
  async retryLocalStorage() {
    const result = await this.storage.retryLocalServer();
    if (!result.ok) {
      this.updateHeader();
      return false;
    }
    if (!this.storage.hasUnsyncedWrites) {
      toast('已重新连接本地硬盘');
      this.updateHeader();
      return true;
    }
    const ok = await this.persist(this.storage.syncSnapshot(this.liveContents()));
    if (ok) toast('已重新连接本地硬盘并同步当前进度');
    this.updateHeader();
    return ok;
  }

  async exportRawArchive() {
    return this.storage.exportRaw();
  }

  health(): Readonly<StorageHealth> { return this.storage.health; }
}

