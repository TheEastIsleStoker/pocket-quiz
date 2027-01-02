/**
 * Pocket Quiz V2.0 — 全局共享类型契约
 *
 * 本文件是 UI / 领域层 / 存储层 / 渲染层之间唯一的类型来源。
 * 任何模块都不得重复定义这里的结构，避免契约漂移。
 */

/* ==========================================================================
 * 1. 基础字面量联合
 * ========================================================================== */

/** 题型 */
export type QuestionKind = 'choice' | 'proof';

/** 选择题作答模式：单选 / 多选 */
export type ChoiceMode = 'single' | 'multiple';

/** 学习模式：随机抽题 / 顺序通关 / 模拟考场 */
export type StudyMode = 'random' | 'sequential' | 'exam';

/** 证明题抽取策略 */
export type ProofMode = 'no_proof' | 'only_proof' | 'mixed';

/** 一次作答的结果 */
export type AttemptOutcome = 'right' | 'wrong' | 'dont_know';

/** 进错题本的原因 */
export type WrongReason = '' | 'auto' | 'manual';

/** 掌握状态（题库浏览筛选用） */
export type MasteryStatus = 'unseen' | 'learning' | 'shaky' | 'wrongbook' | 'mastered' | 'due';

/** 错题本打印模板 */
export type PrintTemplate = 'questions_only' | 'with_explanations' | 'answer_key_end';

/** 主题 */
export type ThemeName = 'light' | 'warm' | 'dark';

/** 字号档位 */
export type FontSizeName = 'sm' | 'md' | 'lg';

/** 题目作答状态 */
export type SessionStatus = 'unanswered' | 'verifying' | 'right' | 'wrong' | 'dont_know';

/** 证明题第一次自评 */
export type ProofFirstPick = 'know' | 'dont_know' | null;

/** 题库来源 */
export type BankSource = 'catalog' | 'manifest' | 'local' | 'import' | 'unknown';

/* ==========================================================================
 * 2. 题目与题库
 * ========================================================================== */

/** 选择题选项 */
export interface ChoiceOption {
  id: string;
  text: string;
}

/** 题目公共字段 */
export interface QuestionBase {
  id: string;
  bankId: string;
  bankTitle: string;
  /** 在题库中的原始顺序，顺序通关依赖它 */
  orderIndex: number;
  kind: QuestionKind;
  mode: ChoiceMode | 'proof';
  originType: string;
  /** 章节（考点大类） */
  category: string;
  /** 考点标签 */
  tags: string[];
  sourceRef: string;
  stem: string;
  /** 题干配图（相对路径或 data: URI） */
  images?: string[];
  /** 解析配图 */
  explanationImages?: string[];
  /** 题干、配图与判分内容的指纹 */
  fingerprint?: string;
}

/** 选择题 */
export interface ChoiceQuestion extends QuestionBase {
  kind: 'choice';
  mode: ChoiceMode;
  options: ChoiceOption[];
  correctOptionIds: string[];
  /** 默认展示的教材式标准解答 */
  solution?: string;
  explanation: string;
}

/** 证明题 */
export interface ProofQuestion extends QuestionBase {
  kind: 'proof';
  mode: 'proof';
  keyIdea: string;
  proofSteps: string[];
  checkPoints: string[];
}

/** 任意题目 */
export type Question = ChoiceQuestion | ProofQuestion;

/** 题库质检发现的问题 */
export interface BankIssue {
  code: string;
  message: string;
  questionId?: string;
  severity: 'info' | 'warning' | 'error';
}

/** 标准化后的题库 */
export interface Bank {
  bankId: string;
  bankVersion: string;
  subject: string;
  /** 消歧后的展示标题 */
  title: string;
  /** 消歧前的原始标题 */
  baseTitle: string;
  description: string;
  fileName: string;
  source: BankSource;
  questions: Question[];
  /** 原始题库自带的 issues，标准化时必须保留 */
  issues: BankIssue[];
  /** 原始 JSON 对象，便于导出目录 */
  rawObject?: unknown;
}

/** 名称计数项（清单 / 质检报告共用） */
export interface NameCount {
  name: string;
  count: number;
}

/** 题库清单条目 */
export interface BankManifestEntry {
  source?: BankSource;
  bankId: string;
  fileName: string;
  chunkFile: string;
  subject: string;
  title: string;
  description: string;
  bankVersion: string;
  totalCount: number;
  choiceCount: number;
  proofCount: number;
  categories: NameCount[];
  originTypes: NameCount[];
  tags: NameCount[];
  issuesCount: number;
}

/** 题库清单 */
export interface BankManifest {
  generatedAt: string;
  version: number;
  banks: BankManifestEntry[];
}

/** 质检警告码 */
export type BankQualityCode =
  | 'missing_tags'
  | 'forbidden_jump_word'
  | 'unbalanced_braces'
  | 'duplicate_stem'
  | 'missing_explanation'
  | 'missing_correct_answer'
  | 'invalid_option'
  | 'empty_stem'
  | 'other';

/** 单条质检警告 */
export interface BankQualityWarning {
  code: BankQualityCode;
  message: string;
  questionId?: string;
  level: 'info' | 'warning' | 'error';
}

/** 题库质检报告 */
export interface BankQualityReport {
  bankId: string;
  title: string;
  totalQuestions: number;
  choiceCount: number;
  proofCount: number;
  issuesCount: number;
  warnings: BankQualityWarning[];
}

/* ==========================================================================
 * 3. 学习记录
 * ========================================================================== */

/** 单题学习记录 */
export interface QuestionRecord {
  attempts: number;
  rightCount: number;
  /** 距上次移出错题本以来的连续未掌握次数，>=2 自动进错题本 */
  wrongStreak: number;
  /** 连续答对次数 */
  rightStreak: number;
  /** 在错题本中连续答对次数，>=2 毕业 */
  wbRightStreak: number;
  totalWrong: number;
  inWrongBook: boolean;
  wrongReason: WrongReason;
  /** 从错题本毕业的次数 */
  graduatedCount: number;
  addedAt: number;
  lastPracticedAt: number;
  /** 下次复习时间戳（ms），0 表示未排期 */
  nextReviewAt: number;
  /** SM-2 间隔天数 */
  intervalDays: number;
  /** SM-2 难度因子 */
  easeFactor: number;
  /** 独立好题收藏（与错题本解耦，不参与连对毕业） */
  isFavorite: boolean;
  /** 最近一次收藏时间戳（ms） */
  favoritedAt: number;
  /** 一键手动标为已掌握（立即退出复习/错题队列，答错自动解除） */
  manualMastered: boolean;
  note: string;
  fingerprint?: string;
}

/** 学习记录表：key = makeQuestionKey(bankId, questionId) */
export type StatsMap = Record<string, QuestionRecord>;

/**
 * 一次作答的结算结果（间隔重复模块返回）。
 *
 * - `record`：更新后的新记录（不是入参对象本身）
 * - `previous`：修改前的深拷贝快照，供 UI 做「4.5 秒撤销」
 * - `graduatedThisTurn`：本次作答是否触发了错题本毕业
 * - `autoAddedThisTurn`：本次作答是否触发了自动加入错题本
 */
export interface AttemptResult {
  record: QuestionRecord;
  previous: QuestionRecord;
  graduatedThisTurn: boolean;
  autoAddedThisTurn: boolean;
}

/** 作答流水 */
export interface AttemptLogEntry {
  /** 旧流水没有幂等键。新流水按会话和题目唯一。 */
  attemptId?: string;
  ts: number;
  key: string;
  bankId: string;
  category: string;
  tags: string[];
  outcome: AttemptOutcome;
}

/** 顺序通关游标表：key = 筛选签名，value = 下一题的 orderIndex */
export type SequentialCursors = Record<string, number>;

/* ==========================================================================
 * 4. 答题会话
 * ========================================================================== */

/** 选项在当前题目中的显示映射（打乱后 displayKey 与 origId 分离） */
export interface DisplayOption {
  displayKey: string;
  origId: string;
  text: string;
}

/** 会话中的一道题 */
export interface SessionItem {
  question: Question;
  displayOptions: DisplayOption[];
  selectedOrigIds: string[];
  status: SessionStatus;
  proofFirstPick: ProofFirstPick;
  countedInStats: boolean;
  autoAddedThisTurn: boolean;
  graduatedThisTurn: boolean;
  streakAfterJudge: number;
  /** 🚩 标记不确定 */
  flagged: boolean;
}

/** 抽题配置 */
export interface SessionConfig {
  mode: StudyMode;
  bankIds: string[];
  /** 作用域化的章节 key（bankId::category） */
  selectedScopedCats: string[];
  originTypes: string[];
  tags: string[];
  /** 抽题数量，'all' 表示全部 */
  tier: number | 'all';
  smartWeight: boolean;
  shuffleOptions: boolean;
  proofMode: ProofMode;
  /** 顺序通关：跳过已掌握 */
  skipMastered: boolean;
  /** 顺序通关：仅从未做题 */
  onlyUnseen: boolean;
  /** 模拟考场时长（分钟） */
  durationMinutes?: number;
  /** 模拟考场题量 */
  examTier?: number | 'all';
  title?: string;
}

/** 进行中的答题会话 */
export interface QuizSession {
  id: string;
  title: string;
  mode: StudyMode;
  config: SessionConfig;
  items: SessionItem[];
  currentIndex: number;
  createdAt: number;
  updatedAt: number;
  /** 考场剩余秒数 */
  examRemainingSeconds?: number;
  examDurationMinutes?: number;
  /** 被 🚩 标记的题目 key */
  flaggedKeys: string[];
  finished: boolean;
}

/** 持久化后的会话条目（只存可序列化的最小信息） */
export interface PersistedSessionItem {
  key: string;
  bankId: string;
  questionId: string;
  fingerprint?: string;
  displayOptions: DisplayOption[];
  selectedOrigIds: string[];
  status: SessionStatus;
  proofFirstPick: ProofFirstPick;
  countedInStats: boolean;
  flagged: boolean;
}

/** 持久化后的会话 */
export interface PersistedSession {
  version: 2;
  id: string;
  title: string;
  mode: StudyMode;
  config: SessionConfig;
  items: PersistedSessionItem[];
  currentIndex: number;
  createdAt: number;
  updatedAt: number;
  submittedAt?: number;
  poolKeys?: string[];
  examRemainingSeconds?: number;
  examDurationMinutes?: number;
  flaggedKeys: string[];
  finished: boolean;
}

/* ==========================================================================
 * 5. 用户偏好
 * ========================================================================== */

/** 用户偏好 */
export interface UserPrefs {
  theme: ThemeName;
  fontSize: FontSizeName;
  activeSubject: string;
  /** null 表示首次启动时全选 */
  selectedBankIds: string[] | null;
  proofMode: ProofMode;
  selectedScopedCats: string[];
  selectedOriginTypes: string[];
  selectedTier: number | 'all';
  smartWeight: boolean;
  shuffleOptions: boolean;
  autoNext: boolean;
  wbRevealAll: boolean;
  wbDrillTier: number;
  /** 每日目标题量 */
  dailyGoal: number;
  /** 模拟考场默认时长（分钟） */
  examDurationMinutes: number;
  /** 模拟考场默认题量 */
  examTier: number | 'all';
  /** 上次进入的模式 */
  studyMode: StudyMode;
  /** 顺序通关：默认跳过已掌握 */
  sequentialSkipMastered: boolean;
  /** 顺序通关：默认仅从未做题 */
  sequentialOnlyUnseen: boolean;
  /** 随机抽题：默认排除已掌握 */
  randomSkipMastered: boolean;
  /** 随机抽题：默认仅抽未做新题 */
  randomOnlyUnseen: boolean;
}

/* ==========================================================================
 * 6. 判卷与分析
 * ========================================================================== */

/** 单题判定结果 */
export interface JudgeResult {
  correct: boolean;
  outcome: AttemptOutcome;
  /** 多选时漏选的正确选项 */
  missing: string[];
  /** 多选时多选的错误选项 */
  extra: string[];
}

/** 诊断分桶（章节 / 考点） */
export interface DiagnosticBucket {
  name: string;
  total: number;
  correct: number;
  wrong: number;
  /** 正确率 0~1 */
  accuracy: number;
}

/** 考场批量评分报告 */
export interface ExamGradeReport {
  total: number;
  correct: number;
  wrong: number;
  /** 未作答 */
  skipped: number;
  /** 正确率 0~1 */
  accuracy: number;
  /** 百分制得分 */
  score: number;
  /** 用时（秒） */
  durationSeconds: number;
  byCategory: DiagnosticBucket[];
  byTag: DiagnosticBucket[];
}

/** 章节掌握度 */
export interface ChapterMastery {
  /** 作用域化 key：bankId::category */
  scopedKey: string;
  bankId: string;
  category: string;
  /** 题库内该章节总题数 */
  total: number;
  /** 已作答题数 */
  attempted: number;
  correct: number;
  wrong: number;
  /** 正确率 0~1 */
  accuracy: number;
  /** 掌握度 0~1 */
  mastery: number;
  wrongBookCount: number;
}

/** 考点统计 */
export interface TagStat {
  tag: string;
  attempts: number;
  correct: number;
  wrong: number;
  /** 错误率 0~1 */
  errorRate: number;
  accuracy: number;
}

/** 今日统计 */
export interface TodayStats {
  /** YYYY-MM-DD */
  date: string;
  count: number;
  right: number;
  wrong: number;
  accuracy: number;
  goal: number;
  /** 目标完成百分比 0~100 */
  goalPercent: number;
  goalReached: boolean;
}

/** 单日活动柱 */
export interface ActivityDay {
  /** YYYY-MM-DD */
  date: string;
  /** MM-DD */
  label: string;
  count: number;
  right: number;
  wrong: number;
}

/* ==========================================================================
 * 7. 存储
 * ========================================================================== */

/** 存储键名（v1 = 旧版，v2 = 本次升级） */
export const STORAGE_KEYS = {
  v1Stats: 'portable_quiz_stats_v1',
  v1Prefs: 'portable_quiz_prefs_v1',
  stats: 'portable_quiz_stats_v2',
  prefs: 'portable_quiz_prefs_v2',
  attemptLog: 'portable_quiz_attempt_log_v2',
  activeSession: 'portable_quiz_active_session_v2',
  sequentialCursors: 'portable_quiz_sequential_cursors_v2',
  extraBanks: 'portable_quiz_extra_banks_v2',
  snapshot: 'portable_quiz_snapshot_v2',
  migration: 'portable_quiz_migration_v2',
  receipts: 'portable_quiz_receipts_v2',
  lastSavedAt: 'portable_quiz_saved_v2',
  lastBackupAt: 'portable_quiz_backup_v2',
} as const;

/** IndexedDB 库名 */
export const IDB_NAMES = {
  /** 旧版：仅存放导入的题库 */
  v1ExtraBanks: 'PortableQuizExtraBanksDB',
  /** 新版：kv + extra_banks */
  v2: 'PocketQuizV2DB',
} as const;

/** 存储后端类型：浏览器存储或「开始刷题」本地硬盘 JSON 服务 */
export type StorageBackendKind = 'indexeddb' | 'localstorage' | 'memory' | 'local-file';

export interface StorageHealth {
  backend: StorageBackendKind;
  protocol: 'file' | 'http' | 'https' | 'other';
  status: 'persistent' | 'degraded' | 'corrupt';
  lastSavedAt: number;
  lastError: string | null;
  persisted: boolean | null;
  lastBackupAt: number;
  /** 本地硬盘后端的最近失败类型（用于区分重试/刷新/重新打开等恢复操作） */
  localErrorReason?: 'disconnected' | 'revision_conflict' | 'unauthorized' | 'server_error' | 'corrupt' | null;
}

/** 本地硬盘 data/progress.json 中 data 字段的完整快照（与 storage/backend.ts 的 Data 结构一致） */
export interface LocalFileSnapshot {
  stats: StatsMap;
  prefs: UserPrefs;
  attemptLog: AttemptLogEntry[];
  activeSession: PersistedSession | null;
  sequentialCursors: SequentialCursors;
  extraBanks: Bank[];
  migration: MigrationState | null;
  receipts: string[];
  lastSavedAt: number;
  lastBackupAt: number;
}

/** 本地硬盘进度文件信封：data/progress.json */
export interface LocalFileEnvelope {
  schemaVersion: 2;
  revision: number;
  updatedAt: string;
  data: LocalFileSnapshot;
}

export type LocalFileHealthStatus = 'ok' | 'missing' | 'corrupt';

/** GET /api/health 响应 */
export interface LocalFileHealth {
  ok: true;
  mode: 'local-file';
  dataFile: string;
  revision: number;
  status: LocalFileHealthStatus;
  updatedAt: string | number | null;
  error?: string;
}

export interface MigrationState {
  v1StatsMigrated: boolean;
  v1PrefsMigrated: boolean;
  v1ExtraBanksMigrated: boolean;
  completedAt: number;
}

export interface BankDependency {
  bankId: string;
  source: BankSource;
  bankVersion: string;
}

export type RestoreMode = 'replace' | 'merge';

/** 备份文件格式 */
export interface StorageBackupV2 {
  backupFormat: 'portable-quiz-backup-v2';
  version: 2;
  exportedAt: string;
  stats: StatsMap;
  prefs: UserPrefs;
  attemptLog: AttemptLogEntry[];
  sequentialCursors: SequentialCursors;
  extraBanks: Bank[];
  bankDependencies: BankDependency[];
  activeSession: PersistedSession | null;
}

/** 备份导入结果 */
export interface BackupImportResult {
  ok: boolean;
  error?: string;
  stats: StatsMap;
  prefs: UserPrefs;
  attemptLog: AttemptLogEntry[];
  sequentialCursors: SequentialCursors;
  extraBanks: Bank[];
  missingBankDependencies: BankDependency[];
  /** 统计恢复的条目数 */
  restoredStats: number;
  restoredAttempts: number;
}

/* ==========================================================================
 * 8. 常量与工具
 * ========================================================================== */

/** 一天毫秒数 */
export const DAY_MS = 86_400_000;

/** 答错后的短间隔：12 小时 */
export const SHORT_REVIEW_MS = 12 * 3_600_000;

/** 默认难度因子 */
export const DEFAULT_EASE_FACTOR = 2.5;

/** 最低难度因子 */
export const MIN_EASE_FACTOR = 1.3;

/** 最高难度因子 */
export const MAX_EASE_FACTOR = 3.0;

/** 最大间隔天数 */
export const MAX_INTERVAL_DAYS = 180;

/** 作答流水最大条数 */
export const MAX_ATTEMPT_LOG = 5000;

/** 默认每日目标 */
export const DEFAULT_DAILY_GOAL = 20;

/** 顺序通关筛选签名分隔符 */
export const CURSOR_KEY_SEPARATOR = '::';

/**
 * 生成题目记录 key：encodeURIComponent(bankId)::encodeURIComponent(questionId)
 * 与 v1 版保持一致，保证旧数据可被识别。
 */
export function makeQuestionKey(bankId: string, questionId: string): string {
  return encodeURIComponent(String(bankId)) + '::' + encodeURIComponent(String(questionId));
}

/**
 * 解析题目记录 key，格式非法返回 null。
 */
export function parseQuestionKey(key: string): { bankId: string; questionId: string } | null {
  const raw = String(key ?? '');
  const idx = raw.indexOf('::');
  if (idx <= 0) return null;
  const bankId = raw.slice(0, idx);
  const questionId = raw.slice(idx + 2);
  if (!bankId || !questionId) return null;
  try {
    return { bankId: decodeURIComponent(bankId), questionId: decodeURIComponent(questionId) };
  } catch {
    return { bankId, questionId };
  }
}

/** 默认用户偏好 */
export const DEFAULT_USER_PREFS: UserPrefs = {
  theme: 'light',
  fontSize: 'md',
  activeSubject: '',
  selectedBankIds: null,
  proofMode: 'no_proof',
  selectedScopedCats: ['all'],
  selectedOriginTypes: ['all'],
  selectedTier: 10,
  smartWeight: true,
  shuffleOptions: false,
  autoNext: true,
  wbRevealAll: false,
  wbDrillTier: 10,
  dailyGoal: DEFAULT_DAILY_GOAL,
  examDurationMinutes: 60,
  examTier: 'all',
  studyMode: 'random',
  sequentialSkipMastered: false,
  sequentialOnlyUnseen: false,
  randomSkipMastered: false,
  randomOnlyUnseen: false,
};

/** 新建一条空的学习记录 */
export function createQuestionRecord(init: Partial<QuestionRecord> = {}): QuestionRecord {
  return {
    attempts: 0,
    rightCount: 0,
    wrongStreak: 0,
    rightStreak: 0,
    wbRightStreak: 0,
    totalWrong: 0,
    inWrongBook: false,
    wrongReason: '',
    graduatedCount: 0,
    addedAt: 0,
    lastPracticedAt: 0,
    nextReviewAt: 0,
    intervalDays: 0,
    easeFactor: DEFAULT_EASE_FACTOR,
    isFavorite: false,
    favoritedAt: 0,
    manualMastered: false,
    note: '',
    fingerprint: undefined,
    ...init,
  };
}
