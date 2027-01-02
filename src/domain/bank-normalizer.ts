/**
 * Pocket Quiz V2.0 — 题库标准化与质检
 *
 * 职责：
 * 1. 把各种「半成品」题库 JSON 标准化为统一的 Bank / Question 结构并做完整校验；
 * 2. 保留题库自带的 issues、配图字段与题号指纹；
 * 3. 重名题库消歧（bankId 唯一 + 标题可辨识）；
 * 4. 题库质检（缺标签 / 跳步词 / 花括号不平衡 / 重复题干 等）。
 *
 * 纯函数模块：不修改入参、不依赖 DOM、不发起网络请求。
 */

import { computeFingerprint, normalizeForFingerprint } from './fingerprint';
import { validateLatexBraces } from './json-repair';
import type {
  Bank,
  BankIssue,
  BankQualityCode,
  BankQualityReport,
  BankQualityWarning,
  BankSource,
  ChoiceOption,
  Question,
} from '../types';

/* ==========================================================================
 * 常量
 * ========================================================================== */

/** 解析式里禁止出现的「跳步词」——出现即说明解析没有推导过程 */
export const FORBIDDEN_JUMP_WORDS: readonly string[] = [
  '显然',
  '易得',
  '不难看出',
  '容易看出',
  '众所周知',
];

/** 选项 id 兜底字母表 */
const OPTION_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** 默认章节名 */
const DEFAULT_CATEGORY = '默认章节';

/** 默认题库版本号 */
const DEFAULT_BANK_VERSION = '1.0.0';

/** 默认题库来源 */
const DEFAULT_BANK_SOURCE: BankSource = 'catalog';

/* ==========================================================================
 * 内部工具
 * ========================================================================== */

/** 是否为普通对象（排除数组与 null） */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 宽松取字符串（null / undefined / 对象 → ''） */
function toStr(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** 取数组中的字符串项 */
function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => toStr(item));
}

/**
 * 提取配图列表：仅接受非空字符串数组（过滤空串 / 非字符串），路径原样保留。
 */
function toImageList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    out.push(trimmed);
  }
  return out.length ? out : undefined;
}

/** 把题库 issues 数组标准化为 BankIssue[] */
function normalizeIssues(rawIssues: unknown): BankIssue[] {
  if (!Array.isArray(rawIssues)) return [];
  const out: BankIssue[] = [];
  for (const item of rawIssues) {
    if (typeof item === 'string') {
      const message = item.trim();
      if (!message) continue;
      out.push({ code: 'legacy', message, severity: 'warning' });
      continue;
    }
    if (!isPlainObject(item)) continue;
    const code = toStr(item.code).trim() || 'legacy';
    const message = toStr(item.message).trim();
    const questionId = toStr(item.questionId).trim();
    const rawSeverity = toStr(item.severity).trim();
    const severity: BankIssue['severity'] =
      rawSeverity === 'info' || rawSeverity === 'warning' || rawSeverity === 'error'
        ? rawSeverity
        : 'warning';
    const issue: BankIssue = { code, message, severity };
    if (questionId) issue.questionId = questionId;
    out.push(issue);
  }
  return out;
}

/** 取文件基名（去扩展名） */
function baseNameWithoutExt(fileName: string): string {
  return fileName.replace(/\.json$/i, '');
}

/* ==========================================================================
 * 题号分配
 * ========================================================================== */

/**
 * 为题库内所有题目分配唯一题号。
 *
 * - 显式声明的 id 优先分配，重复 id 自动追加 `_2`、`_3` 后缀；
 * - 缺 id 时按序号补零生成 `Q001 / Q002 ...`；
 * - 生成或改名的 id 都不会占用其它题目显式声明的 id（避免覆盖已有题）。
 */
function assignQuestionIds(rawQuestions: unknown[]): string[] {
  const explicitIds: (string | null)[] = rawQuestions.map((item) => {
    if (!isPlainObject(item)) return null;
    return toStr(item.id).trim() || null;
  });

  // 其它题目显式声明的 id，改名时必须避开
  const explicitIdSet = new Set<string>();
  for (const id of explicitIds) {
    if (id) explicitIdSet.add(id);
  }

  const used = new Set<string>();
  const result: (string | null)[] = explicitIds.map((explicit) => {
    if (!explicit) return null;
    if (!used.has(explicit)) {
      used.add(explicit);
      return explicit;
    }
    const base = explicit;
    let suffix = 2;
    let candidate = `${base}_${suffix}`;
    while (used.has(candidate) || explicitIdSet.has(candidate)) {
      suffix += 1;
      candidate = `${base}_${suffix}`;
    }
    used.add(candidate);
    return candidate;
  });

  // 缺省题号按序号补零，与已有 id 冲突时向后顺延
  rawQuestions.forEach((item, index) => {
    if (result[index]) return;
    let seq = index + 1;
    let candidate = `Q${String(seq).padStart(3, '0')}`;
    while (used.has(candidate) || explicitIdSet.has(candidate)) {
      seq += 1;
      candidate = `Q${String(seq).padStart(3, '0')}`;
    }
    used.add(candidate);
    result[index] = candidate;
  });

  return result.map((id, index) => id ?? `Q${String(index + 1).padStart(3, '0')}`);
}

/* ==========================================================================
 * 选项解析
 * ========================================================================== */

/**
 * 解析选项：支持数组形态（对象 / 字符串）与对象形态（{A: '...'}）。
 *
 * 选项 id 一律大写；缺省按位置分配 A/B/C…；重复 id 抛错。
 */
function parseOptions(rawOptions: unknown, context: string): ChoiceOption[] {
  const options: ChoiceOption[] = [];

  if (Array.isArray(rawOptions)) {
    rawOptions.forEach((item, index) => {
      const letter = OPTION_LETTERS[index] ?? String(index + 1);
      if (isPlainObject(item)) {
        const rawId = toStr(item.id ? item.id : item.key).trim().toUpperCase();
        options.push({
          id: rawId || letter,
          text: toStr(item.text).trim(),
        });
      } else {
        options.push({ id: letter, text: toStr(item).trim() });
      }
    });
  } else if (isPlainObject(rawOptions)) {
    for (const key of Object.keys(rawOptions)) {
      const id = key.trim().toUpperCase();
      if (!id) continue;
      options.push({ id, text: toStr(rawOptions[key]).trim() });
    }
  }

  if (options.length < 2) {
    throw new Error(`${context} 选项不足 2 个`);
  }

  const seen = new Set<string>();
  for (const opt of options) {
    if (seen.has(opt.id)) {
      throw new Error(`${context} 存在重复选项 ID: ${opt.id}`);
    }
    seen.add(opt.id);
  }

  return options;
}

/**
 * 从 correctOptionIds / answer 中挑出真正携带答案的那一份。
 *
 * `correctOptionIds: []` 视为未提供，回退到 `answer`。
 */
function pickAnswerSource(primary: unknown, fallback: unknown): unknown {
  if (Array.isArray(primary)) {
    return primary.length ? primary : fallback;
  }
  if (typeof primary === 'string') {
    return primary.trim() ? primary : fallback;
  }
  return primary ?? fallback;
}

/**
 * 解析正确答案：支持数组与字符串（'AB'）两种形态。
 *
 * 引用了不存在的选项抛错；去重后为空抛错。
 */
function parseCorrectOptionIds(
  rawCorrect: unknown,
  options: ChoiceOption[],
  context: string,
): string[] {
  const validIds = new Set(options.map((opt) => opt.id));
  const collected: string[] = [];

  if (Array.isArray(rawCorrect)) {
    for (const item of rawCorrect) {
      const id = toStr(item).trim().toUpperCase();
      if (id) collected.push(id);
    }
  } else if (typeof rawCorrect === 'string') {
    const compact = rawCorrect.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (validIds.has(compact)) {
      // 整体就是一个选项 id
      collected.push(compact);
    } else {
      for (const ch of compact) collected.push(ch);
    }
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const id of collected) {
    if (!validIds.has(id)) {
      throw new Error(`${context} 正确答案引用了不存在的选项: ${id}`);
    }
    if (seen.has(id)) continue;
    seen.add(id);
    deduped.push(id);
  }

  if (!deduped.length) {
    throw new Error(`${context} 正确答案为空`);
  }

  return deduped;
}

/* ==========================================================================
 * 题库标准化
 * ========================================================================== */

/**
 * 校验并标准化题库对象。
 *
 * @param rawBank     原始题库 JSON（任意结构，非法时抛错）
 * @param fileName    题库文件名 / 相对路径（用于推导 bankId / subject / title）
 * @param sourceType  题库来源
 * @param forcedBankId 强制指定的 bankId（优先级最高）
 */
export function normalizeAndValidateBank(
  rawBank: unknown,
  fileName: string,
  sourceType?: BankSource,
  forcedBankId?: string,
): Bank {
  if (!isPlainObject(rawBank) || !Array.isArray(rawBank.questions)) {
    throw new Error(`文件 [${toStr(fileName)}] 缺少顶层 questions 数组`);
  }

  const cleanRelPath = toStr(fileName).replace(/\\/g, '/');
  const baseFileLabel = baseNameWithoutExt(cleanRelPath.split('/').pop() ?? '');
  const pathParts = cleanRelPath.split('/');
  const inferredSubject = pathParts.length > 1 ? (pathParts[0] ?? '').trim() : '';

  const bankId =
    toStr(forcedBankId).trim() || toStr(rawBank.bankId).trim() || baseFileLabel.trim();
  const subject = toStr(rawBank.subject).trim() || inferredSubject;
  const title = toStr(rawBank.title).trim() || baseFileLabel;
  const description = toStr(rawBank.description).trim();

  const rawQuestions = rawBank.questions as unknown[];
  const questionIds = assignQuestionIds(rawQuestions);
  const questions: Question[] = [];

  rawQuestions.forEach((rawQ, index) => {
    const qId = questionIds[index] ?? `Q${String(index + 1).padStart(3, '0')}`;
    const context = `题库 [${title}] 第 ${index + 1} 题 (${qId})`;

    if (!isPlainObject(rawQ)) {
      throw new Error(`${context} 题目数据非法`);
    }

    const stem = (toStr(rawQ.stem) || toStr(rawQ.question)).trim();
    if (!stem) {
      throw new Error(`${context} 题干为空`);
    }

    const kind: 'choice' | 'proof' = rawQ.kind === 'proof' ? 'proof' : 'choice';
    const originType =
      toStr(rawQ.originType).trim() || (kind === 'proof' ? '证明题' : '选择题');
    const category = toStr(rawQ.category).trim() || DEFAULT_CATEGORY;
    const tags = toStringArray(rawQ.tags);
    const sourceRef = toStr(rawQ.sourceRef).trim();

    const images = toImageList(rawQ.images);
    const explanationImages = toImageList(rawQ.explanationImages);

    if (kind === 'proof') {
      let proofSteps: string[] = [];
      if (Array.isArray(rawQ.proofSteps)) {
        proofSteps = toStringArray(rawQ.proofSteps);
      } else if (rawQ.solution) {
        proofSteps = toStr(rawQ.solution)
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean);
      }
      let checkPoints: string[] = [];
      if (Array.isArray(rawQ.checkPoints)) {
        checkPoints = toStringArray(rawQ.checkPoints);
      } else if (Array.isArray(rawQ.rubric)) {
        checkPoints = toStringArray(rawQ.rubric);
      }

      const question: Question = {
        id: qId,
        bankId,
        bankTitle: title,
        orderIndex: index,
        kind: 'proof',
        mode: 'proof',
        originType,
        category,
        tags,
        sourceRef,
        stem,
        keyIdea: toStr(rawQ.keyIdea).trim(),
        proofSteps,
        checkPoints,
        ...(images ? { images } : {}),
        ...(explanationImages ? { explanationImages } : {}),
      };
      question.fingerprint = computeFingerprint(question);
      questions.push(question);
      return;
    }

    const options = parseOptions(rawQ.options, context);
    // 正确答案来源：correctOptionIds 优先，其次 answer；两者都支持数组与 'AB' 字符串
    const rawCorrect = pickAnswerSource(rawQ.correctOptionIds, rawQ.answer);
    const correctOptionIds = parseCorrectOptionIds(rawCorrect, options, context);
    const mode: 'single' | 'multiple' =
      rawQ.mode === 'multiple' || correctOptionIds.length > 1 ? 'multiple' : 'single';
    const solution = toStr(rawQ.solution).trim();
    const explanation = toStr(rawQ.explanation).trim();

    const question: Question = {
      id: qId,
      bankId,
      bankTitle: title,
      orderIndex: index,
      kind: 'choice',
      mode,
      originType,
      category,
      tags,
      sourceRef,
      stem,
      options,
      correctOptionIds,
      ...(solution ? { solution } : {}),
      explanation,
      ...(images ? { images } : {}),
      ...(explanationImages ? { explanationImages } : {}),
    };
    question.fingerprint = computeFingerprint(question);
    questions.push(question);
  });

  return {
    bankId,
    bankVersion: toStr(rawBank.bankVersion).trim() || DEFAULT_BANK_VERSION,
    subject,
    title,
    baseTitle: title,
    description,
    fileName: cleanRelPath || toStr(fileName),
    source: sourceType ?? DEFAULT_BANK_SOURCE,
    questions,
    issues: normalizeIssues(rawBank.issues),
    rawObject: rawBank,
  };
}

/* ==========================================================================
 * 重名消歧
 * ========================================================================== */

/**
 * 重名题库消歧。
 *
 * - bankId 重复：后出现的追加 `-2`、`-3` 后缀，并同步更新该库所有题目的 bankId；
 * - 标题重复（按 baseTitle 分组）：追加来源标识（如 ` [高等数学综合题库]`），
 *   并同步更新该库所有题目的 bankTitle。
 */
export function disambiguateDuplicateBanks(banks: Bank[]): Bank[] {
  const list = Array.isArray(banks) ? banks.slice() : [];
  const usedBankIds = new Set<string>();

  // 题库自带的 bankId，改名时不能占用其它题库已有的 id
  const reservedBankIds = new Set<string>();
  for (const bank of list) {
    if (!bank) continue;
    const id = toStr(bank.bankId).trim();
    if (id) reservedBankIds.add(id);
  }

  // 1) bankId 唯一化
  for (const bank of list) {
    if (!bank) continue;
    const original = toStr(bank.bankId).trim();
    let finalId = original;
    if (usedBankIds.has(finalId)) {
      let suffix = 2;
      let candidate = `${original}-${suffix}`;
      while (usedBankIds.has(candidate) || reservedBankIds.has(candidate)) {
        suffix += 1;
        candidate = `${original}-${suffix}`;
      }
      finalId = candidate;
    }
    usedBankIds.add(finalId);
    if (finalId !== original) {
      bank.bankId = finalId;
      for (const q of bank.questions ?? []) {
        q.bankId = finalId;
      }
    }
  }

  // 2) 标题分组
  const titleCounts = new Map<string, number>();
  for (const bank of list) {
    if (!bank) continue;
    const base = toStr(bank.baseTitle || bank.title).trim();
    titleCounts.set(base, (titleCounts.get(base) ?? 0) + 1);
  }

  const usedTitles = new Set<string>();
  for (const bank of list) {
    if (!bank) continue;
    const base = toStr(bank.baseTitle || bank.title).trim();
    if ((titleCounts.get(base) ?? 0) > 1) {
      const fileLabel = baseNameWithoutExt(
        toStr(bank.fileName || bank.bankId).split('/').pop() ?? '',
      );
      let title = `${base} [${fileLabel}]`;
      if (usedTitles.has(title)) {
        title = `${title} (${bank.bankId})`;
      }
      bank.title = title;
    } else {
      bank.title = base;
    }
    usedTitles.add(bank.title);
    for (const q of bank.questions ?? []) {
      q.bankTitle = bank.title;
    }
  }

  return list;
}

/* ==========================================================================
 * 质检
 * ========================================================================== */

/** 构造一条质检警告 */
function warning(
  code: BankQualityCode,
  message: string,
  questionId?: string,
  level: BankQualityWarning['level'] = 'warning',
): BankQualityWarning {
  const item: BankQualityWarning = { code, message, level };
  if (questionId) item.questionId = questionId;
  return item;
}

/**
 * 题库质检：收集缺标签、跳步词、花括号不平衡、重复题干等问题。
 */
export function inspectBankQuality(bank: Bank): BankQualityReport {
  const warnings: BankQualityWarning[] = [];
  const questions = bank?.questions ?? [];

  function checkBraces(id: string, label: string, text: string) {
    const { balanced, openCount, closeCount } = validateLatexBraces(text);
    if (!balanced) {
      warnings.push(warning(
        'unbalanced_braces',
        `题目 ${id} ${label} LaTeX 花括号不平衡（左 ${openCount} / 右 ${closeCount}）`,
        id,
      ));
    }
  }

  let choiceCount = 0;
  let proofCount = 0;

  // 归一化题干 → 出现次数（用于重复题干检测）
  const stemCounts = new Map<string, number>();
  for (const q of questions) {
    const norm = normalizeForFingerprint(q.stem ?? '');
    if (!norm) continue;
    stemCounts.set(norm, (stemCounts.get(norm) ?? 0) + 1);
  }

  for (const q of questions) {
    if (q.kind === 'choice') choiceCount += 1;
    else proofCount += 1;

    // 缺标签
    if (!q.tags || !q.tags.length) {
      warnings.push(warning('missing_tags', `题目 ${q.id} 缺少考点标签`, q.id));
    }

    // 题干为空
    if (!toStr(q.stem).trim()) {
      warnings.push(warning('empty_stem', `题目 ${q.id} 题干为空`, q.id, 'error'));
    }

    if (q.kind === 'choice') {
      const solution = toStr(q.solution).trim();
      const explanation = toStr(q.explanation).trim();

      // 跳步词
      if (solution || explanation) {
        for (const word of FORBIDDEN_JUMP_WORDS) {
          const inSolution = solution.includes(word);
          if (inSolution || explanation.includes(word)) {
            warnings.push(
              warning(
                'forbidden_jump_word',
                `题目 ${q.id} ${inSolution ? '标准解答' : '解析'}中出现跳步词「${word}」，缺少推导过程`,
                q.id,
              ),
            );
            break;
          }
        }
      } else {
        warnings.push(warning('missing_explanation', `题目 ${q.id} 缺少解析`, q.id));
      }

      checkBraces(q.id, '题干', q.stem ?? '');
      if (solution) checkBraces(q.id, '标准解答', solution);
      if (explanation) checkBraces(q.id, '解析', explanation);

      // 兜底：正确答案 / 选项合法性
      if (!q.correctOptionIds || !q.correctOptionIds.length) {
        warnings.push(
          warning('missing_correct_answer', `题目 ${q.id} 没有正确答案`, q.id, 'error'),
        );
      }
      const optionIds = new Set((q.options ?? []).map((opt) => opt.id));
      if (optionIds.size !== (q.options ?? []).length) {
        warnings.push(
          warning('invalid_option', `题目 ${q.id} 存在重复选项 ID`, q.id, 'error'),
        );
      }
      if ((q.options ?? []).length < 2) {
        warnings.push(
          warning('invalid_option', `题目 ${q.id} 选项不足 2 个`, q.id, 'error'),
        );
      }
      for (const id of q.correctOptionIds ?? []) {
        if (!optionIds.has(id)) {
          warnings.push(
            warning(
              'invalid_option',
              `题目 ${q.id} 正确答案引用了不存在的选项: ${id}`,
              q.id,
              'error',
            ),
          );
        }
      }
    } else {
      // 证明题：题干 + 关键思路 + 证明步骤的花括号平衡
      const proofText = [q.keyIdea, ...(q.proofSteps ?? [])].join('\n');
      const stemBrace = validateLatexBraces(q.stem ?? '');
      if (!stemBrace.balanced) {
        warnings.push(
          warning(
            'unbalanced_braces',
            `题目 ${q.id} 题干 LaTeX 花括号不平衡（左 ${stemBrace.openCount} / 右 ${stemBrace.closeCount}）`,
            q.id,
          ),
        );
      }
      const proofBrace = validateLatexBraces(proofText);
      if (proofText.trim() && !proofBrace.balanced) {
        warnings.push(
          warning(
            'unbalanced_braces',
            `题目 ${q.id} 证明过程 LaTeX 花括号不平衡（左 ${proofBrace.openCount} / 右 ${proofBrace.closeCount}）`,
            q.id,
          ),
        );
      }
    }

    // 重复题干
    const norm = normalizeForFingerprint(q.stem ?? '');
    if (norm && (stemCounts.get(norm) ?? 0) > 1) {
      warnings.push(
        warning('duplicate_stem', `题目 ${q.id} 与题库内其它题目题干重复`, q.id),
      );
    }
  }

  return {
    bankId: toStr(bank?.bankId),
    title: toStr(bank?.title),
    totalQuestions: questions.length,
    choiceCount,
    proofCount,
    issuesCount: (bank?.issues ?? []).length,
    warnings,
  };
}
