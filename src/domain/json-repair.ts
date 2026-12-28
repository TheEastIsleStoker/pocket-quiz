/**
 * Pocket Quiz V2.0 — 题库 JSON 容错解析与 LaTeX 反斜杠修复
 *
 * 背景：AI 生成的题库 JSON 经常把 LaTeX 命令写成**单反斜杠**（`\frac`），
 * 而 JSON 规范要求 `\f` / `\b` / `\t` / `\n` / `\r` 是合法转义，于是
 * `JSON.parse` 会把 `\frac` 里的 `\f` 悄悄吃掉变成 formfeed（0x0C），
 * `\beta` 变成 backspace（0x08），`\times` / `\tan` 变成 tab（0x09），
 * `\to` / `\right` 变成换行 / 回车 —— 题干里的 LaTeX 语义被静默破坏。
 *
 * 本模块提供：
 * - `repairLatexEscapesInJson`：字符级扫描，把损坏的 LaTeX 反斜杠补回双写；
 * - `parseBankJsonSafely` / `tryParseBankJson`：容错解析；
 * - `detectControlArtifacts`：体检用的破坏痕迹扫描；
 * - `validateLatexBraces`：LaTeX 花括号平衡校验。
 *
 * 设计约束：只动 JSON **字符串字面量内部**的内容，字符串外的字符一个字节都不改。
 */

/**
 * 会被 JSON 解释成控制字符的转义前缀（`\b` `\f` `\n` `\r` `\t`）。
 * 只有这些字母开头的反斜杠存在歧义：既可能是合法 JSON 转义，也可能是被吃掉一半的 LaTeX 命令。
 */
const AMBIGUOUS_ESCAPES: Record<string, true> = {
  b: true,
  f: true,
  n: true,
  r: true,
  t: true,
};

/**
 * 已知 LaTeX 命令名（按 JSON 转义首字母分组）。
 *
 * 只有首字母属于歧义转义前缀的命令需要登记：反斜杠后的第一个字母决定了这个反斜杠
 * 会被 JSON 当成什么转义，所以命令名必须与首字母对应 —— 例如 `\text` 属于 `t` 组，
 * 而 `\n` + `text` 里的 `text` 并不是 LaTeX 命令（那是合法的 JSON 换行转义）。
 *
 * 其它首字母（`\alpha` `\sin` `\lim` `\int` `\sqrt` `\pi` `\lambda` …）在 JSON 里
 * 本身就是非法转义，无条件补成双反斜杠即可，无需在此登记。
 */
const LATEX_COMMANDS_BY_ESCAPE: Record<string, Record<string, true>> = {
  // \b：\bar \begin \beta \big 系列 \binom …
  b: {
    bar: true, bars: true, begin: true, beta: true, between: true, bf: true,
    big: true, bigcap: true, bigcirc: true, bigcup: true, bigg: true, biggl: true,
    biggm: true, biggr: true, bigl: true, bigm: true, bign: true, bigr: true,
    bigsqcup: true, bigtriangledown: true, bigtriangleup: true, biguplus: true,
    bigvee: true, bigwedge: true, binom: true, bmod: true, boxed: true,
    boxedast: true, boxdot: true, boxminus: true, boxplus: true, boxtimes: true,
  },
  // \f：\frac \forall …
  f: {
    fallback: true, fbox: true, forall: true, frac: true, frown: true,
  },
  // \n：\nabla \ne \neq \neg \not \notin \nu \nexists \nsubseteq …
  n: {
    nabla: true, nearrow: true, neg: true, ne: true, neq: true, neqs: true,
    nexists: true, ni: true, nmid: true, nparallel: true, nprec: true,
    npreceq: true, nRightarrow: true, nrightarrow: true, nshortmid: true,
    nshortparallel: true, nsubseteq: true, nsubseteqq: true, nsucc: true,
    nsucceq: true, nsupseteq: true, nsupseteqq: true, nth: true, nu: true,
    nwarrow: true, not: true, notin: true,
  },
  // \r：\right \rho \rightarrow …
  r: {
    rangle: true, rceil: true, rho: true, right: true, rightarrow: true,
    rightleftharpoons: true, rightharpoon: true, rightharpoondown: true,
    rightharpoonup: true, rightleftarrows: true, rightsquigarrow: true,
    righttriangle: true, rmid: true, rtimes: true, rvert: true,
  },
  // \t：\times \tan \tanh \to \text \tfrac \theta \top …
  t: {
    tan: true, tanh: true, text: true, textbf: true, textbi: true, textit: true,
    textnormal: true, textsf: true, texttt: true, textup: true, tfrac: true,
    therefore: true, theta: true, thetasym: true, thickapprox: true,
    thicksim: true, times: true, to: true, top: true, triangle: true,
    triangleright: true, trianglerighteq: true, triangleq: true,
  },
};

/** 字符是否为 ASCII 字母 */
function isAsciiLetter(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

/**
 * 读取从 `start` 开始的一段连续 ASCII 字母（LaTeX 命令名）。
 * 遇到非字母（数字、空白、`{`、`\` 等）即停止。
 */
function readAsciiWord(text: string, start: number): string {
  let end = start;
  while (end < text.length && isAsciiLetter(text[end]!)) end++;
  return text.slice(start, end);
}

/**
 * 修复 JSON 字符串里被吃掉的 LaTeX 反斜杠。
 *
 * 规则（只在 JSON 字符串字面量内部生效）：
 * - 合法 JSON 转义 `\"` `\\` `\/` `\uXXXX` 原样保留；
 * - `\u` 后不是 4 位十六进制 → 视为非法转义，按 LaTeX 命令补成双反斜杠；
 * - 歧义转义（`\b` `\f` `\n` `\r` `\t`）：若其后的命令名是已知 LaTeX 命令，
 *   说明原文是单反斜杠 LaTeX → 补成双反斜杠；否则保留为合法 JSON 转义；
 * - 其它字母开头的反斜杠（如 `\alpha` `\sin` `\,` `\{`）是非法 JSON 转义 → 补成双反斜杠；
 * - 字符串内部的裸控制字符（0x08/0x09/0x0A/0x0C/0x0D）转成对应的 JSON 转义序列；
 * - 字符串**外面**的字符一个都不动。
 *
 * 该函数对已经正确的 JSON 是幂等的（输出与输入等价）。
 */
export function repairLatexEscapesInJson(jsonStr: string): string {
  const src = typeof jsonStr === 'string' ? jsonStr : String(jsonStr ?? '');
  const n = src.length;
  let out = '';
  let inString = false;
  let i = 0;

  while (i < n) {
    const ch = src[i]!;

    if (!inString) {
      // 字符串之外：只跟踪字符串起止，其它字符原样保留
      if (ch === '"') inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === '"') {
      inString = false;
      out += ch;
      i++;
      continue;
    }

    if (ch === '\\') {
      const next = i + 1 < n ? src[i + 1]! : '';
      if (next === '') {
        // 字符串末尾的孤立反斜杠：转义掉
        out += '\\\\';
        i++;
        continue;
      }
      if (next === '"' || next === '\\' || next === '/') {
        // 合法 JSON 转义：原样保留
        out += '\\' + next;
        i += 2;
        continue;
      }
      if (next === 'u') {
        const hex = src.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += src.slice(i, i + 6);
          i += 6;
          continue;
        }
        // 非法的 \u 序列：只能是 LaTeX 命令（如 \underline）
        out += '\\\\';
        i++;
        continue;
      }
      if (AMBIGUOUS_ESCAPES[next] === true) {
        const command = readAsciiWord(src, i + 1);
        if (LATEX_COMMANDS_BY_ESCAPE[next]?.[command] === true) {
          // 原文是单反斜杠的 LaTeX 命令（\frac / \beta / \times …）
          out += '\\\\';
          i++;
          continue;
        }
        // 真的是合法 JSON 转义（换行 / 制表 / 回车），保留
        out += '\\' + next;
        i += 2;
        continue;
      }
      if (isAsciiLetter(next)) {
        // 非法 JSON 转义（\alpha \sin \lim …）：补成双反斜杠
        out += '\\\\';
        i++;
        continue;
      }
      // 非字母的其它转义（\, \; \{ \} \! …）：同样补成双反斜杠
      out += '\\\\';
      i++;
      continue;
    }

    // 字符串内部的裸控制字符：JSON 不允许裸出现，转成转义序列
    const code = ch.charCodeAt(0);
    if (code === 0x08) {
      out += '\\b';
      i++;
      continue;
    }
    if (code === 0x09) {
      out += '\\t';
      i++;
      continue;
    }
    if (code === 0x0a) {
      out += '\\n';
      i++;
      continue;
    }
    if (code === 0x0c) {
      out += '\\f';
      i++;
      continue;
    }
    if (code === 0x0d) {
      out += '\\r';
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * 扫描文本里的控制字符损坏痕迹，返回形如 `['\\f', '\\b']` 的描述数组
 * （描述使用字面量两字符形式，即反斜杠 + 字母）。
 *
 * 识别两类痕迹：
 * 1. 真实控制字符：0x0C → `\f`、0x08 → `\b`、0x09 且后面紧跟字母 → `\t`；
 * 2. JSON 上下文里的单反斜杠 LaTeX 命令（如 `\frac` 被写成 `\f`）→ 对应首字母。
 */
export function detectControlArtifacts(text: string): string[] {
  const src = typeof text === 'string' ? text : String(text ?? '');
  // 动态收集 + 去重，Set 保留首次出现的顺序
  const artifacts = new Set<string>();

  // 真实控制字符：与 JSON 上下文无关，始终检测
  for (let i = 0; i < src.length; i++) {
    const code = src.charCodeAt(i);
    if (code === 0x0c) artifacts.add('\\f');
    else if (code === 0x08) artifacts.add('\\b');
    else if (code === 0x09) {
      const next = src[i + 1];
      if (next !== undefined && isAsciiLetter(next)) artifacts.add('\\t');
    }
  }

  const trimmed = src.replace(/^﻿/, '').trim();
  const jsonLike = trimmed.startsWith('{') || trimmed.startsWith('[');

  if (jsonLike) {
    // JSON 上下文：字符串内部出现「单反斜杠 + 已知 LaTeX 命令」即为损坏
    let inString = false;
    let i = 0;
    while (i < src.length) {
      const ch = src[i]!;
      if (!inString) {
        if (ch === '"') inString = true;
        i++;
        continue;
      }
      if (ch === '"') {
        inString = false;
        i++;
        continue;
      }
      if (ch === '\\') {
        const next = i + 1 < src.length ? src[i + 1]! : '';
        if (next === '"' || next === '\\' || next === '/') {
          i += 2;
          continue;
        }
        if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
          i += 6;
          continue;
        }
        if (
          AMBIGUOUS_ESCAPES[next] === true &&
          LATEX_COMMANDS_BY_ESCAPE[next]?.[readAsciiWord(src, i + 1)] === true
        ) {
          artifacts.add('\\' + next);
        }
        i++;
        continue;
      }
      i++;
    }
  } else {
    // 普通文本：只把「后面不接字母」的字面量 `\f` / `\b` / `\t` 视为可疑，
    // 避免把合法的 LaTeX（\frac \beta \tan）误判成损坏
    for (let i = 0; i < src.length; i++) {
      if (src[i] !== '\\') continue;
      const next = src[i + 1];
      if (next !== 'f' && next !== 'b' && next !== 't') continue;
      const after = src[i + 2];
      if (after !== undefined && isAsciiLetter(after)) continue;
      artifacts.add('\\' + next);
    }
  }

  return [...artifacts];
}

/**
 * 校验 LaTeX 花括号是否平衡。
 *
 * - 被转义的 `\{` `\{`（前面是奇数个反斜杠）不计入统计；
 * - 用栈判断顺序，前面的 `}` 会被视为不匹配；
 * - `balanced` 表示左右括号数量相等且扫描顺序没有错配。
 */
export function validateLatexBraces(text: string): {
  balanced: boolean;
  openCount: number;
  closeCount: number;
} {
  const src = typeof text === 'string' ? text : String(text ?? '');
  let openCount = 0;
  let closeCount = 0;
  let mismatched = false;
  const stack: number[] = [];

  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '\\') {
      // 跳过反斜杠及其后的一个字符：奇数个反斜杠时后面的括号被转义
      i += 2;
      continue;
    }
    if (ch === '{') {
      openCount++;
      stack.push(i);
      i++;
      continue;
    }
    if (ch === '}') {
      closeCount++;
      if (stack.length === 0) mismatched = true;
      else stack.pop();
      i++;
      continue;
    }
    i++;
  }

  return {
    balanced: openCount === closeCount && !mismatched && stack.length === 0,
    openCount,
    closeCount,
  };
}

/** 解析过程的内部结果 */
interface ParseOutcome<T> {
  /** 解析结果；失败时为 undefined */
  data: T | undefined;
  /** 是否使用了修复后的文本 */
  repaired: boolean;
  /** 发现的损坏痕迹 / 失败原因 */
  artifacts: string[];
  /** 失败时的异常对象 */
  error?: Error;
}

/** 深度遍历解析结果里的所有字符串，收集控制字符损坏痕迹 */
function collectValueArtifacts(value: unknown): string[] {
  const artifacts = new Set<string>();
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      for (let i = 0; i < node.length; i++) {
        const code = node.charCodeAt(i);
        if (code === 0x0c) artifacts.add('\\f');
        else if (code === 0x08) artifacts.add('\\b');
        else if (code === 0x09) {
          const next = node[i + 1];
          if (next !== undefined && isAsciiLetter(next)) artifacts.add('\\t');
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node && typeof node === 'object') {
      for (const key of Object.keys(node as Record<string, unknown>)) {
        walk((node as Record<string, unknown>)[key]);
      }
    }
  };
  walk(value);
  return [...artifacts];
}

/** 把 JSON.parse 的异常包装成可读的中文错误（含出错行号） */
function buildParseError(err: unknown, text: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const reason = raw.replace(/\s*\(line \d+ column \d+\)\s*$/, '').trim();
  let line = 1;
  const match = /position (\d+)/.exec(raw);
  if (match) {
    const pos = Number(match[1]);
    if (Number.isFinite(pos) && pos >= 0) {
      line = 1;
      const limit = Math.min(pos, text.length);
      for (let i = 0; i < limit; i++) {
        if (text[i] === '\n') line++;
      }
    }
  }
  return new Error(`题库 JSON 解析失败：${reason}（第 ${line} 行附近）`);
}

/**
 * 内部解析流程：先直接 `JSON.parse`，失败或检测到控制字符损坏时再走修复流程。
 */
function parseBankJsonInternal<T>(rawText: string): ParseOutcome<T> {
  const cleaned = String(rawText ?? '').replace(/^﻿/, '').trim();
  if (!cleaned) {
    const error = new Error('题库 JSON 解析失败：内容为空（第 1 行附近）');
    return { data: undefined, repaired: false, artifacts: ['题库内容为空'], error };
  }

  let direct: T;
  try {
    direct = JSON.parse(cleaned) as T;
  } catch (err) {
    // 直接解析失败：修复后重试
    const repairedText = repairLatexEscapesInJson(cleaned);
    try {
      const fixed = JSON.parse(repairedText) as T;
      const artifacts = detectControlArtifacts(cleaned);
      if (artifacts.length === 0) {
        artifacts.push(err instanceof Error ? err.message : String(err));
      }
      return { data: fixed, repaired: repairedText !== cleaned, artifacts };
    } catch (repairErr) {
      const error = buildParseError(repairErr, repairedText);
      return {
        data: undefined,
        repaired: false,
        artifacts: [error.message],
        error,
      };
    }
  }

  // 直接解析成功：检查结果里是否出现了被吃掉的控制字符
  // （同时扫描原始文本，捕捉 `\to` / `\right` / `\neq` 这类会被解析成换行/回车、肉眼看不出来的损坏）
  const artifacts = [...new Set([...collectValueArtifacts(direct), ...detectControlArtifacts(cleaned)])];
  if (artifacts.length === 0) {
    return { data: direct, repaired: false, artifacts: [] };
  }

  const repairedText = repairLatexEscapesInJson(cleaned);
  if (repairedText === cleaned) {
    // 修复不会改变内容（例如合法的 `\t`），直接返回原解析结果
    return { data: direct, repaired: false, artifacts };
  }
  try {
    const fixed = JSON.parse(repairedText) as T;
    return { data: fixed, repaired: true, artifacts };
  } catch {
    // 修复后依然失败：退回直接解析的结果（它至少是合法 JSON）
    return { data: direct, repaired: false, artifacts };
  }
}

/**
 * 容错解析题库 JSON。
 *
 * 处理流程：
 * 1. 去掉 BOM 与首尾空白；
 * 2. 先尝试直接 `JSON.parse`，成功后检查结果里是否混入了被破坏的控制字符；
 * 3. 解析失败或检测到损坏 → 调用 `repairLatexEscapesInJson` 修复后重新解析；
 * 4. 仍然失败 → 抛出带中文说明与出错行号的 `Error`。
 */
export function parseBankJsonSafely<T = unknown>(rawText: string): T {
  const outcome = parseBankJsonInternal<T>(rawText);
  if (outcome.data === undefined) {
    throw outcome.error ?? new Error(`题库 JSON 解析失败：${outcome.artifacts[0] ?? '未知原因'}`);
  }
  return outcome.data;
}

/**
 * 容错解析题库 JSON（不抛异常）。
 *
 * 失败时 `data` 为 `undefined`（不是 `null`），失败原因写入 `artifacts`。
 * `repaired` 表示结果是否来自修复后的文本。
 */
export function tryParseBankJson<T = unknown>(rawText: string): {
  data: T;
  repaired: boolean;
  artifacts: string[];
} {
  const outcome = parseBankJsonInternal<T>(rawText);
  return {
    data: outcome.data as T,
    repaired: outcome.repaired,
    artifacts: outcome.artifacts,
  };
}
