/**
 * Pocket Quiz V2.0 — 渲染层：离线 KaTeX 公式渲染 + 原生 MathML 兜底
 *
 * 设计要点：
 * 1. 公式优先走离线 KaTeX（assets/vendor/katex/katex.min.js），无 KaTeX 时退回
 *    旧版原生 MathML 渲染器（assets/math-render.js），两者都没有时降级为纯文本。
 * 2. 安全底线：KaTeX 固定 `trust: false`，绝不使用 `innerHTML` 写入题库/用户原始文本；
 *    纯文本、粗体、行内代码一律走 `textContent` + `createElement`。
 * 3. 零依赖、零网络请求：KaTeX 与 MathRenderer 都是运行时注入的全局对象，
 *    模块本身不 import 任何第三方包。
 */

declare global {
  interface Window {
    /** 离线 KaTeX（运行时由 assets/vendor/katex/katex.min.js 注入） */
    katex?: {
      renderToString(expr: string, opts?: object): string;
    };
    /** 旧版原生 MathML 渲染器（运行时由 assets/math-render.js 注入） */
    MathRenderer?: {
      renderRichText(el: HTMLElement, text: string): void;
      appendRichContent(el: HTMLElement, text: string): void;
      renderStructuredExplanation(el: HTMLElement, raw: string): void;
      parseLatexToMathML(latex: string, displayMode: boolean): Node;
    };
  }
}

/** 公式渲染引擎 */
export type MathEngineKind = 'katex' | 'mathml' | 'text';

/** 公式渲染结果 */
export interface MathRenderResult {
  /** 可直接写入容器的 HTML 片段（text 引擎下为已转义的纯文本） */
  html: string;
  /** 实际使用的渲染引擎 */
  engine: MathEngineKind;
}

/** 公式渲染选项 */
export interface MathRenderOptions {
  /** 是否行间公式，默认 false */
  displayMode?: boolean;
}

/** KaTeX 固定参数：trust:false 是 XSS 安全底线，任何情况下都不得改成 true */
const KATEX_BASE_OPTIONS = {
  trust: false,
  strict: false,
  throwOnError: false,
  output: 'html'
} as const;

/**
 * 构造 KaTeX 参数：在固定安全参数之上附带 displayMode。
 * 行间公式（$$...$$）必须传 displayMode:true 才能按展示样式排版。
 */
function buildKatexOptions(displayMode: boolean): Record<string, unknown> {
  return { ...KATEX_BASE_OPTIONS, displayMode };
}

/** 结构化解析支持的区块标记 */
const SECTION_MARKER_RE = /【(?:破题|思路|步骤|解析|避坑|易错)】/y;

/** 步骤起始标记（①②③ / 第X步 / 1.） */
const STEP_HEADER_RE = /^([①②③④⑤⑥⑦⑧⑨⑩]|第[一二三四五六七八九十\d]+步|\d+[\.、\)])/;

/** 步骤起始标记（不含纯数字列表，用于判断上一行是否已经是步骤） */
const STEP_HEADER_STRICT_RE = /^([①②③④⑤⑥⑦⑧⑨⑩]|第[一二三四五六七八九十\d]+步)/;

/**
 * HTML 转义（& < > " '），用于纯文本降级输出。
 */
function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 仅返回序列化的标记；失败时由调用者转义原公式，不能把 textContent 当成 HTML。
 */
function serializeNode(node: Node): string {
  const maybeElement = node as unknown as { outerHTML?: string };
  if (typeof maybeElement.outerHTML === 'string') return maybeElement.outerHTML;
  if (typeof XMLSerializer !== 'undefined') {
    try {
      return new XMLSerializer().serializeToString(node);
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * 把 LaTeX 渲染为 HTML 片段。
 *
 * 优先级：KaTeX → 原生 MathML → 转义纯文本。
 */
export function renderMathToHtml(
  latex: string,
  opts?: MathRenderOptions
): MathRenderResult {
  const displayMode = opts?.displayMode ?? false;
  const source = typeof latex === 'string' ? latex : String(latex ?? '');
  // Node 测试环境没有 window，必须做存在性判断
  const win = typeof window !== 'undefined' ? window : undefined;

  // 1. 离线 KaTeX 优先
  if (win && win.katex && typeof win.katex.renderToString === 'function') {
    try {
      const html = win.katex.renderToString(source, buildKatexOptions(displayMode));
      if (typeof html === 'string' && html.length > 0) {
        return { html, engine: 'katex' };
      }
    } catch {
      // throwOnError:false 理论上不会走到这里，兜底继续降级
    }
  }

  // 2. 原生 MathML 兜底
  if (win && win.MathRenderer && typeof win.MathRenderer.parseLatexToMathML === 'function') {
    try {
      const node = win.MathRenderer.parseLatexToMathML(source, displayMode);
      const html = node ? serializeNode(node) : '';
      if (html.length > 0) {
        return { html, engine: 'mathml' };
      }
    } catch {
      // MathML 解析失败，继续降级
    }
  }

  // 3. 纯文本降级（必须转义）
  return { html: escapeHtml(source), engine: 'text' };
}

/**
 * 把公式渲染进指定容器：生成 <span class="math-katex|math-mathml|math-text">。
 */
export function renderMath(
  el: HTMLElement,
  latex: string,
  opts?: MathRenderOptions
): void {
  const { html, engine } = renderMathToHtml(latex, opts);
  const span = document.createElement('span');
  span.className =
    engine === 'katex' ? 'math-katex' : engine === 'mathml' ? 'math-mathml' : 'math-text';
  if (engine === 'text') {
    // 原始文本一律走 textContent，绝不写入 innerHTML
    span.textContent = typeof latex === 'string' ? latex : String(latex ?? '');
  } else {
    // KaTeX 输出已由 trust:false 消毒；MathML 由本仓库自有解析器生成
    span.innerHTML = html;
  }
  el.textContent = '';
  el.appendChild(span);
}

/**
 * 写入纯文本并处理换行（用 <br> 分隔）。
 */
function appendTextWithLineBreaks(container: HTMLElement, txt: string): void {
  const lines = txt.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) container.appendChild(document.createElement('br'));
    if (lines[i].length > 0) {
      container.appendChild(document.createTextNode(lines[i]));
    }
  }
}

/**
 * 写入纯文本段落，并解析 **粗体**。
 */
function appendPlainWithBold(container: HTMLElement, chunk: string): void {
  const boldRegex = /\*\*([^*]+)\*\*/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null = boldRegex.exec(chunk);
  while (match !== null) {
    if (match.index > lastIdx) {
      appendTextWithLineBreaks(container, chunk.slice(lastIdx, match.index));
    }
    const strong = document.createElement('strong');
    appendTextWithLineBreaks(strong, match[1]);
    container.appendChild(strong);
    lastIdx = match.index + match[0].length;
    match = boldRegex.exec(chunk);
  }
  if (lastIdx < chunk.length) {
    appendTextWithLineBreaks(container, chunk.slice(lastIdx));
  }
}

interface RichToken {
  kind: 'code' | 'inline' | 'display' | 'escape' | 'section' | 'newline';
  start: number;
  end: number;
}

/** 跳过成对的反斜杠；奇数个反斜杠才会转义后面的定界符。 */
function closingDelimiter(text: string, start: number, delimiter: string): number {
  for (let i = start; i < text.length; i++) {
    if (delimiter === '$' && text[i] === '\n') break;
    if (text[i] === '\\' && text[i + 1] !== '\n') {
      i++;
    } else if (text.startsWith(delimiter, i)) {
      return i;
    }
  }
  return -1;
}

/** 渲染、分区和分步共用同一套边界。未闭合的定界符保留为普通文字。 */
function* scanRichText(text: string): Generator<RichToken> {
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === '$' || next === '`' || next === '【') {
        yield { kind: 'escape', start: i, end: i + 2 };
        i += 2;
      } else {
        i += next === '\\' ? 2 : 1;
      }
    } else if (ch === '$' || ch === '`') {
      const delimiter = text.startsWith('$$', i) ? '$$' : ch;
      const close = closingDelimiter(text, i + delimiter.length, delimiter);
      if (close === -1) {
        i += delimiter.length;
        continue;
      }
      const end = close + delimiter.length;
      const kind = ch === '`' ? 'code' : delimiter === '$$' ? 'display' : 'inline';
      yield { kind, start: i, end };
      i = end;
    } else if (ch === '【') {
      SECTION_MARKER_RE.lastIndex = i;
      if (SECTION_MARKER_RE.test(text)) {
        const end = SECTION_MARKER_RE.lastIndex;
        yield { kind: 'section', start: i, end };
        i = end;
      } else {
        i++;
      }
    } else {
      if (ch === '\n') yield { kind: 'newline', start: i, end: i + 1 };
      i++;
    }
  }
}

function appendRichContent(container: HTMLElement, text: string): void {
  let plainStart = 0;
  for (const { kind, start, end } of scanRichText(text)) {
    if (kind === 'section' || kind === 'newline') continue;
    if (start > plainStart) appendPlainWithBold(container, text.slice(plainStart, start));
    if (kind === 'escape') {
      container.appendChild(document.createTextNode(text[start + 1]));
    } else if (kind === 'code') {
      const code = document.createElement('code');
      code.className = 'inline-code';
      code.textContent = text.slice(start + 1, end - 1);
      container.appendChild(code);
    } else {
      const displayMode = kind === 'display';
      const width = displayMode ? 2 : 1;
      const wrap = document.createElement(displayMode ? 'div' : 'span');
      wrap.className = displayMode ? 'math-display-wrap' : 'math-inline-wrap';
      renderMath(wrap, text.slice(start + width, end - width).trim(), { displayMode });
      container.appendChild(wrap);
    }
    plainStart = end;
  }
  if (plainStart < text.length) appendPlainWithBold(container, text.slice(plainStart));
}

/** 只在扫描器识别出的外层换行处分段，保留公式和代码内的空行。 */
export function appendRichBlocks(container: HTMLElement, text: string): void {
  let lineStart = 0;
  let paragraphStart = -1;
  let list: HTMLUListElement | undefined;
  let display: RichToken | undefined;

  function flushParagraph(end: number) {
    if (paragraphStart < 0) return;
    const paragraph = document.createElement('div');
    paragraph.className = 'exp-para';
    appendRichContent(paragraph, text.slice(paragraphStart, end).trim());
    container.appendChild(paragraph);
    paragraphStart = -1;
  }

  function finishLine(end: number) {
    const line = text.slice(lineStart, end).trim();
    if (line.startsWith('- ') || line.startsWith('• ')) {
      flushParagraph(lineStart);
      if (!list) {
        list = document.createElement('ul');
        list.className = 'exp-list';
        container.appendChild(list);
      }
      const item = document.createElement('li');
      item.className = 'exp-list-item';
      appendRichContent(item, line.slice(2));
      list.appendChild(item);
      return;
    }
    list = undefined;
    if (!line) {
      flushParagraph(lineStart);
    } else if (display && display.end - display.start === line.length) {
      flushParagraph(lineStart);
      appendRichContent(container, line);
    } else if (paragraphStart < 0) {
      paragraphStart = lineStart;
    }
  }

  for (const token of scanRichText(text)) {
    if (token.kind === 'display') display = token;
    if (token.kind === 'newline') {
      finishLine(token.start);
      lineStart = token.end;
      display = undefined;
    }
  }
  finishLine(text.length);
  flushParagraph(text.length);
}

/**
 * 渲染富文本：支持 **粗体**、`行内代码`、$行内公式$、$$块公式$$、\$ 转义与换行。
 */
export function renderRichText(el: HTMLElement, text: string): void {
  el.textContent = '';
  appendRichContent(el, String(text ?? ''));
}

/**
 * 拆分步骤文本行，但确保不把跨行的 $$...$$ 块公式从中间劈断。
 */
function splitStepsPreservingDisplayMath(bodyText: string): string[] {
  const result: string[] = [];
  let buffer: string[] = [];
  let lineStart = 0;
  let displayStart = -1;
  const finishLine = (end: number) => {
    const line = bodyText.slice(lineStart, end).trim();
    if (!line) return;
    // 紧跟文字下方的独行公式归入同一步骤卡片。
    const startsWithDisplay = displayStart >= lineStart && !bodyText.slice(lineStart, displayStart).trim();
    if (buffer.length && (STEP_HEADER_RE.test(line) ||
        (!startsWithDisplay && !STEP_HEADER_STRICT_RE.test(buffer[0])))) {
      result.push(buffer.join('\n'));
      buffer = [];
    }
    buffer.push(line);
  };
  for (const token of scanRichText(bodyText)) {
    if (token.kind === 'display' && displayStart < lineStart) displayStart = token.start;
    if (token.kind === 'newline') {
      finishLine(token.start);
      lineStart = token.end;
    }
  }
  finishLine(bodyText.length);
  if (buffer.length > 0) result.push(buffer.join('\n'));
  return result;
}

/** 单行步骤超过该长度才考虑按中文分号拆成子行，短句保持原样。 */
const STEP_SUBLINE_MIN_LENGTH = 95;

/** 子行最少字符数：拆出的分句过短就并回相邻分句，避免出现没有信息量的碎行。 */
const SUBLINE_MIN_PIECE_LENGTH = 12;

/**
 * 把超长的单行步骤按中文分号 `；` 拆成若干子行。
 *
 * 只在公式（$...$ / $$...$$）、行内代码和 `**粗体**` 之外的分号处断开，绝不劈开定界符；
 * 分句过短时并回相邻分句。返回单元素数组表示不需要拆分。
 */
function splitStepSublines(line: string): string[] {
  if (line.includes('\n') || line.length <= STEP_SUBLINE_MIN_LENGTH) return [line];

  const protectedRanges: Array<[number, number]> = [];
  for (const token of scanRichText(line)) {
    if (token.kind === 'code' || token.kind === 'inline' || token.kind === 'display') {
      protectedRanges.push([token.start, token.end]);
    }
  }
  // 与 appendPlainWithBold 同一套规则：粗体内的分号不得把 `**...**` 劈进两个子行。
  const boldRegex = /\*\*([^*]+)\*\*/g;
  for (let match = boldRegex.exec(line); match !== null; match = boldRegex.exec(line)) {
    protectedRanges.push([match.index, match.index + match[0].length]);
  }

  // 分号留在上一分句末尾：不丢字，渲染结果与原文逐字一致。
  const clauses: string[] = [];
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] !== '；') continue;
    if (protectedRanges.some(([from, to]) => i >= from && i < to)) continue;
    clauses.push(line.slice(start, i + 1));
    start = i + 1;
  }
  if (start < line.length) clauses.push(line.slice(start));
  if (clauses.length < 2) return [line];

  const merged: string[] = [];
  for (const clause of clauses) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && clause.trim().length < SUBLINE_MIN_PIECE_LENGTH) {
      merged[merged.length - 1] = previous + clause;
    } else {
      merged.push(clause);
    }
  }
  // 首句过短时并入下一句，保证每个子行都能独立读懂。
  if (merged.length > 1 && merged[0].trim().length < SUBLINE_MIN_PIECE_LENGTH) {
    merged[1] = merged[0] + merged[1];
    merged.shift();
  }
  if (merged.length < 2 || merged.some(clause => clause.trim().length < SUBLINE_MIN_PIECE_LENGTH)) {
    return [line];
  }
  return merged;
}

/**
 * 渲染一个步骤条目：超长单行按分号拆成 `div.exp-subline` 子行，否则整行渲染。
 */
function appendStepItem(container: HTMLElement, stepLine: string): void {
  const sItem = document.createElement('div');
  sItem.className = 'exp-step-item';
  const clauses = splitStepSublines(stepLine);
  if (clauses.length < 2) {
    appendRichContent(sItem, stepLine);
  } else {
    for (const clause of clauses) {
      const subline = document.createElement('div');
      subline.className = 'exp-subline';
      appendRichContent(subline, clause);
      sItem.appendChild(subline);
    }
  }
  container.appendChild(sItem);
}

/**
 * 渲染结构化答案解析：按 【破题】/【思路】/【步骤】/【解析】/【避坑】/【易错】 切分区块。
 */
export function renderStructuredExplanation(
  el: HTMLElement,
  raw: string,
  { collapsePitfall = true }: { collapsePitfall?: boolean } = {}
): void {
  el.textContent = '';
  const text = String(raw ?? '').replace(/\r\n/g, '\n').trim();

  if (!text) {
    const emptyTip = document.createElement('p');
    emptyTip.className = 'exp-plain-line muted-text';
    emptyTip.textContent = '本题暂无详细文字解析，请对照上方标绿的正确答案核对。';
    el.appendChild(emptyTip);
    return;
  }

  const sections: { tag: string; body: string }[] = [];
  let lastPos = 0;
  let tag = '步骤';
  for (const token of scanRichText(text)) {
    if (token.kind !== 'section') continue;
    const body = text.slice(lastPos, token.start).trim();
    if (body) sections.push({ tag, body });
    tag = text.slice(token.start + 1, token.end - 1);
    lastPos = token.end;
  }

  // 无标记：按行渲染成普通条目
  if (lastPos === 0) {
    // 双层解析（collapsePitfall=false）里的无标记分析按富文本块渲染：
    // 段落与 `- ` / `• ` 列项成段成列表，不会退化成带字面 `- ` 的步骤行。
    if (!collapsePitfall) {
      appendRichBlocks(el, text);
      return;
    }
    const paragraphs = splitStepsPreservingDisplayMath(text);
    for (const paragraph of paragraphs) {
      const line = paragraph.trim();
      if (!line) continue;
      appendStepItem(el, line);
    }
    return;
  }

  const tailBody = text.slice(lastPos).trim();
  if (tailBody) sections.push({ tag, body: tailBody });

  for (const sec of sections) {
    let typeClass: 'idea' | 'steps' | 'pitfall' = 'steps';
    let labelText = '📝 详细过程';

    if (sec.tag === '破题' || sec.tag === '思路') {
      typeClass = 'idea';
      labelText = sec.tag === '思路' ? '💡 思路点拨' : '💡 破题思路';
    } else if (sec.tag === '避坑' || sec.tag === '易错') {
      typeClass = 'pitfall';
      labelText = sec.tag === '易错' ? '⚠️ 易错点' : collapsePitfall ? '⚠️ 易错避坑（点击查看）' : '⚠️ 易错避坑';
    }

    const collapsible = typeClass === 'pitfall' && collapsePitfall;
    const block = document.createElement(collapsible ? 'details' : 'div');
    block.className = `exp-section exp-section-${typeClass}`;
    if (collapsible) {
      block.className += ' exp-pitfall-toggle';
      (block as HTMLDetailsElement).open = false;
    }

    const badge = document.createElement(collapsible ? 'summary' : 'div');
    badge.className = 'exp-section-label';
    badge.textContent = labelText;
    block.appendChild(badge);

    const bodyWrap = document.createElement('div');
    bodyWrap.className = 'exp-section-body';

    if (typeClass === 'steps') {
      // 步骤区块：①②③ 等各占一行
      const stepLines = splitStepsPreservingDisplayMath(sec.body);
      for (const stepLine of stepLines) {
        appendStepItem(bodyWrap, stepLine);
      }
    } else {
      appendRichBlocks(bodyWrap, sec.body);
    }

    block.appendChild(bodyWrap);
    el.appendChild(block);
  }
}

export function renderChoiceExplanation(
  el: HTMLElement,
  content: { solution?: string; explanation?: string }
): void {
  const solution = content.solution?.trim();
  if (!solution) return renderStructuredExplanation(el, content.explanation ?? '');

  el.textContent = '';
  const standard = document.createElement('div');
  standard.className = 'exp-standard-solution';
  appendRichBlocks(standard, solution);
  el.appendChild(standard);

  const explanation = content.explanation?.trim();
  if (!explanation) return;
  const details = document.createElement('details');
  details.className = 'exp-detail-toggle';
  details.open = false;
  const summary = document.createElement('summary');
  summary.className = 'exp-detail-summary';
  summary.textContent = '💡 思路点拨与易错分析';
  details.appendChild(summary);
  const body = document.createElement('div');
  body.className = 'exp-detail-body';
  renderStructuredExplanation(body, explanation, { collapsePitfall: false });
  details.appendChild(body);
  el.appendChild(details);
}

/** 离线配图仅允许相对 index.html 的本地栅格图片，或完整的栅格图 Base64 数据。 */
export function safeImageSrc(value: string): string | null {
  if (typeof value !== 'string') return null;
  const src = value.trim();
  const header = /^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,/i.exec(src);
  if (header) {
    const payload = src.slice(header[0].length);
    return payload.length % 4 === 0 && /^[a-zA-Z0-9+/]+={0,2}$/.test(payload) ? src : null;
  }

  // 同时检查编码后的分隔符和上级目录，避免 URL 解析时越出应用目录。
  let path = src;
  if (src.includes('%')) {
    try {
      path = decodeURIComponent(src);
    } catch {
      return null;
    }
  }
  if (/^[\s/]|[\u0000-\u001f\u007f\\:%?#<>"]|(?:^|\/)\.\.(?:\/|$)/.test(path)) return null;
  return /\.(?:png|jpe?g|gif|webp|avif|bmp)$/i.test(path) ? src : null;
}

/**
 * 渲染题目配图画廊：仅渲染安全地址，非法地址直接跳过。
 */
export function renderImageGallery(
  el: HTMLElement,
  images: readonly string[],
  onZoom?: (src: string, index: number) => void
): void {
  el.textContent = '';
  let count = 0;
  for (const image of Array.isArray(images) ? images : []) {
    const src = safeImageSrc(image);
    if (!src) continue;
    const index = count++;
    const img = document.createElement('img');
    img.className = 'q-image';
    img.setAttribute('loading', 'lazy');
    img.setAttribute('alt', `题目配图 ${index + 1}`);
    img.setAttribute('src', src);
    if (onZoom) {
      const zoom = document.createElement('button');
      zoom.type = 'button';
      zoom.className = 'q-image-button';
      zoom.setAttribute('aria-label', `放大查看题目配图 ${index + 1}`);
      zoom.addEventListener('click', () => onZoom(src, index));
      zoom.appendChild(img);
      el.appendChild(zoom);
    } else {
      el.appendChild(img);
    }
  }
}
