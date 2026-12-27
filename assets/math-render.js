/**
 * 纯离线安全数学公式与结构化解析渲染引擎 (Zero-CDN / Zero-innerHTML XSS-Safe)
 * 将 $...$ / $$...$$ LaTeX 数学公式转换为浏览器原生 MathML (<math>) 节点，
 * 并支持 **加粗**、`行内代码` 以及【破题】/【步骤】/【避坑】视觉分块排版。
 */
(function () {
  'use strict';

  var MATH_NS = 'http://www.w3.org/1998/Math/MathML';

  var GREEK_AND_SYMBOLS = {
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε',
    zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
    lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
    rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
    phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
    Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
    infty: '∞', partial: '∂', nabla: '∇', emptyset: '∅', varnothing: '∅',
    forall: '∀', exists: '∃', nexists: '∄', ell: 'ℓ', hbar: 'ℏ',
    aleph: 'ℵ', wp: '℘', Re: 'ℜ', Im: 'ℑ'
  };

  var OPERATORS = {
    le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
    approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝',
    pm: '±', mp: '∓', times: '×', div: '÷', cdot: '⋅', ast: '∗', star: '⋆',
    circ: '∘', bullet: '∙', oplus: '⊕', otimes: '⊗',
    in: '∈', notin: '∉', ni: '∋',
    subset: '⊂', supset: '⊃', subseteq: '⊆', supseteq: '⊇',
    nsubseteq: '⊈', subsetneq: '⊊',
    cup: '∪', cap: '∩', setminus: '∖',
    land: '∧', lor: '∨', lnot: '¬', neg: '¬',
    to: '→', rightarrow: '→', leftarrow: '←', gets: '←',leftrightarrow: '↔',
    Rightarrow: '⇒', implies: '⟹', Leftarrow: '⇐',
    Leftrightarrow: '⇔', iff: '⟺', mapsto: '↦',
    uparrow: '↑', downarrow: '↓',
    int: '∫', iint: '∬', iiint: '∭', oint: '∮',
    sum: '∑', prod: '∏', coprod: '∐', bigcup: '⋃', bigcap: '⋂',
    dots: '…', ldots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱',
    mid: '∣', parallel: '∥', perp: '⊥', angle: '∠', triangle: '△',
    therefore: '∴', because: '∵',bmod: 'mod'
  };

  var UNDER_OVER_OPS = {
    sum: true, prod: true, coprod: true, bigcup: true, bigcap: true,
    lim: true, limsup: true, liminf: true, max: true, min: true, sup: true, inf: true
  };

  var FUNCTIONS = {
    sin: 'sin', cos: 'cos', tan: 'tan', cot: 'cot', sec: 'sec', csc: 'csc',
    arcsin: 'arcsin', arccos: 'arccos', arctan: 'arctan',
    sinh: 'sinh', cosh: 'cosh', tanh: 'tanh',
    ln: 'ln', log: 'log', lg: 'lg', exp: 'exp',
    lim: 'lim', limsup: 'lim sup', liminf: 'lim inf',
    max: 'max', min: 'min', sup: 'sup', inf: 'inf',
    det: 'det', dim: 'dim', ker: 'ker', deg: 'deg', gcd: 'gcd', lcm: 'lcm',
    arg: 'arg', mod: 'mod', Pr: 'Pr', rank: 'rank', tr: 'tr'
  };

  var BLACKBOARD = {
    R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', F: '𝔽', P: 'ℙ', E: '𝔼'
  };

  var ACCENTS = {
    bar: '¯', overline: '¯', hat: '^', widehat: '^',
    tilde: '~', widetilde: '~', vec: '→', overrightarrow: '→',
    dot: '˙', ddot: '¨'
  };

  var SPACES = {
    ',': '\u2009', ':': '\u2005', ';': '\u2004', '!': '',
    quad: '\u2003', qquad: '\u2003\u2003', ' ': '\u00A0'
  };

  var DELIM_MAP = {
    '(': '(', ')': ')', '[': '[', ']': ']', '|': '|',
    '{': '{', '}': '}', '\\{': '{', '\\}': '}',
    '\\|': '‖', langle: '⟨', rangle: '⟩',
    lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉', '.': ''
  };

  function mEl(tag, text, attrs) {
    var node = document.createElementNS(MATH_NS, tag);
    if (text !== undefined && text !== null) {
      node.textContent = text;
    }
    if (attrs) {
      for (var k in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, k)) {
          node.setAttribute(k, attrs[k]);
        }
      }
    }
    return node;
  }

  function wrapRow(nodes) {
    if (!nodes || nodes.length === 0) return mEl('mrow');
    if (nodes.length === 1) return nodes[0];
    var row = mEl('mrow');
    for (var i = 0; i < nodes.length; i++) {
      row.appendChild(nodes[i]);
    }
    return row;
  }

  function tokenizeLatex(src) {
    var tokens = [];
    var i = 0;
    var n = src.length;
    while (i < n) {
      var ch = src[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        i++;
        continue;
      }
      if (ch === '\\') {
        if (i + 1 >= n) {
          i++;
          break;
        }
        var next = src[i + 1];
        if ((next >= 'a' && next <= 'z') || (next >= 'A' && next <= 'Z')) {
          var j = i + 1;
          while (j < n && ((src[j] >= 'a' && src[j] <= 'z') || (src[j] >= 'A' && src[j] <= 'Z'))) {
            j++;
          }
          var cmdName = src.slice(i + 1, j);
          if (cmdName === 'text' || cmdName === 'textrm' || cmdName === 'textbf' || cmdName === 'mathrm' || cmdName === 'operatorname') {
            var k = j;
            while (k < n && (src[k] === ' ' || src[k] === '\t')) k++;
            if (k < n && src[k] === '{') {
              var depth = 1;
              var m = k + 1;
              while (m < n && depth > 0) {
                if (src[m] === '\\' && m + 1 < n) { m += 2; continue; }
                if (src[m] === '{') depth++;
                else if (src[m] === '}') depth--;
                m++;
              }
              var rawInner = src.slice(k + 1, depth === 0 ? m - 1 : m);
              tokens.push({ type: 'textcmd', cmd: cmdName, val: rawInner });
              i = m;
              continue;
            }
          }
          tokens.push({ type: 'cmd', val: cmdName });
          i = j;
        } else {
          tokens.push({ type: 'esc', val: next });
          i += 2;
        }
        continue;
      }
      if (ch >= '0' && ch <= '9') {
        var numEnd = i + 1;
        while (numEnd < n && ((src[numEnd] >= '0' && src[numEnd] <= '9') || (src[numEnd] === '.' && numEnd + 1 < n && src[numEnd + 1] >= '0' && src[numEnd + 1] <= '9'))) {
          numEnd++;
        }
        tokens.push({ type: 'num', val: src.slice(i, numEnd) });
        i = numEnd;
        continue;
      }
      if (ch === '{' || ch === '}' || ch === '^' || ch === '_' || ch === '&' || ch === '[' || ch === ']') {
        tokens.push({ type: ch, val: ch });
        i++;
        continue;
      }
      if (ch === '\'') {
        var pEnd = i + 1;
        while (pEnd < n && src[pEnd] === '\'') pEnd++;
        var primeCount = pEnd - i;
        var primeStr = primeCount === 1 ? '′' : (primeCount === 2 ? '″' : '‴');
        tokens.push({ type: 'prime', val: primeStr });
        i = pEnd;
        continue;
      }
      tokens.push({ type: 'char', val: ch });
      i++;
    }
    return tokens;
  }

  function parseLatexToMathML(latex, displayMode) {
    try {
      var tokens = tokenizeLatex(latex);
      var pos = 0;

      function peek() {
        return pos < tokens.length ? tokens[pos] : null;
      }
      function consume() {
        return pos < tokens.length ? tokens[pos++] : null;
      }

      function readRawTextGroup() {
        var t = peek();
        if (!t) return '';
        if (t.type === '{') {
          consume();
          var depth = 1;
          var parts = [];
          while (pos < tokens.length && depth > 0) {
            var cur = consume();
            if (cur.type === '{') {
              depth++;
              parts.push('{');
            } else if (cur.type === '}') {
              depth--;
              if (depth > 0) parts.push('}');
            } else if (cur.type === 'cmd') {
              if (GREEK_AND_SYMBOLS[cur.val]) parts.push(GREEK_AND_SYMBOLS[cur.val]);
              else if (OPERATORS[cur.val]) parts.push(OPERATORS[cur.val]);
              else parts.push(cur.val);
            } else if (cur.type === 'esc') {
              parts.push(cur.val === ' ' ? '\u00A0' : cur.val);
            } else {
              parts.push(cur.val);
            }
          }
          return parts.join('');
        }
        var single = consume();
        return single.val;
      }

      function readDelimiter() {
        var t = consume();
        if (!t) return '';
        if (t.type === 'esc') {
          if (t.val === '{' || t.val === '}') return t.val;
          if (t.val === '|') return '‖';
          return t.val;
        }
        if (t.type === 'cmd') {
          return DELIM_MAP[t.val] !== undefined ? DELIM_MAP[t.val] : '';
        }
        if (t.val === '.') return '';
        return t.val;
      }

      function parseArg() {
        var t = peek();
        if (!t) return mEl('mrow');
        if (t.type === '{') {
          consume();
          var nodes = parseList(function (tok) { return tok.type === '}'; });
          if (peek() && peek().type === '}') consume();
          return wrapRow(nodes);
        }
        // TeX 无花括号单字符参数规则：如 x^12 或 \frac12 只取第一个数字字符 '1'，剩余 '2' 留在流中
        if (t.type === 'num' && t.val.length > 1 && t.val.indexOf('.') === -1) {
          var firstDigit = t.val[0];
          tokens[pos] = { type: 'num', val: t.val.slice(1) };
          return mEl('mn', firstDigit);
        }
        var atom = parseAtom();
        return atom ? atom.node : mEl('mrow');
      }

      function parseOptionalBracket() {
        if (!peek() || peek().type !== '[') return null;
        consume();
        var nodes = parseList(function (tok) { return tok.type === ']'; });
        if (peek() && peek().type === ']') consume();
        return wrapRow(nodes);
      }

      function parseEnvironment(envName) {
        var rows = [];
        var currentRow = [];
        var currentCell = [];

        while (pos < tokens.length) {
          var t = peek();
          if (t.type === 'cmd' && t.val === 'end') {
            consume();
            readRawTextGroup();
            break;
          }
          if (t.type === 'esc' && t.val === '\\') {
            consume();
            currentRow.push(wrapRow(currentCell));
            rows.push(currentRow);
            currentRow = [];
            currentCell = [];
            continue;
          }
          if (t.type === '&') {
            consume();
            currentRow.push(wrapRow(currentCell));
            currentCell = [];
            continue;
          }
          var item = parseScriptedAtom();
          if (item) currentCell.push(item);
          else break;
        }
        if (currentCell.length > 0 || currentRow.length > 0) {
          currentRow.push(wrapRow(currentCell));
          rows.push(currentRow);
        }

        var mtable = mEl('mtable');
        for (var r = 0; r < rows.length; r++) {
          var mtr = mEl('mtr');
          for (var c = 0; c < rows[r].length; c++) {
            var mtd = mEl('mtd');
            if (envName === 'cases') mtd.setAttribute('columnalign', 'left');
            mtd.appendChild(rows[r][c]);
            mtr.appendChild(mtd);
          }
          mtable.appendChild(mtr);
        }

        var openFence = '';
        var closeFence = '';
        if (envName === 'pmatrix') { openFence = '('; closeFence = ')'; }
        else if (envName === 'bmatrix') { openFence = '['; closeFence = ']'; }
        else if (envName === 'Bmatrix') { openFence = '{'; closeFence = '}'; }
        else if (envName === 'vmatrix') { openFence = '|'; closeFence = '|'; }
        else if (envName === 'Vmatrix') { openFence = '‖'; closeFence = '‖'; }
        else if (envName === 'cases') { openFence = '{'; closeFence = ''; }

        if (!openFence && !closeFence) return mtable;
        var wrapper = mEl('mrow');
        if (openFence) wrapper.appendChild(mEl('mo', openFence, { stretchy: 'true' }));
        wrapper.appendChild(mtable);
        if (closeFence) wrapper.appendChild(mEl('mo', closeFence, { stretchy: 'true' }));
        return wrapper;
      }

      function parseAtom() {
        var t = peek();
        if (!t) return null;
        if (t.type === '}') return null;

        if (t.type === '{') {
          consume();
          var inner = parseList(function (tok) { return tok.type === '}'; });
          if (peek() && peek().type === '}') consume();
          return { node: wrapRow(inner), underOver: false };
        }

        if (t.type === 'textcmd') {
          consume();
          if (t.cmd === 'mathrm' || t.cmd === 'operatorname') {
            return { node: mEl('mi', t.val, { mathvariant: 'normal' }), underOver: false };
          }
          var mt = mEl('mtext', t.val.replace(/ /g, '\u00A0'));
          if (t.cmd === 'textbf') mt.setAttribute('mathvariant', 'bold');
          return { node: mt, underOver: false };
        }

        if (t.type === 'num') {
          consume();
          return { node: mEl('mn', t.val), underOver: false };
        }

        if (t.type === 'esc') {
          consume();
          if (SPACES[t.val] !== undefined) {
            return SPACES[t.val] ? { node: mEl('mtext', SPACES[t.val]), underOver: false } : { node: mEl('mrow'), underOver: false };
          }
          if (t.val === '{' || t.val === '}' || t.val === '|' || t.val === '%') {
            return { node: mEl('mo', t.val === '|' ? '‖' : t.val), underOver: false };
          }
          return { node: mEl('mo', t.val), underOver: false };
        }

        if (t.type === 'cmd') {
          consume();
          var cmd = t.val;

          if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
            var num = parseArg();
            var den = parseArg();
            var frac = mEl('mfrac');
            if (cmd === 'dfrac') frac.setAttribute('displaystyle', 'true');
            frac.appendChild(num);
            frac.appendChild(den);
            return { node: frac, underOver: false };
          }

          if (cmd === 'binom') {
            var top = parseArg();
            var bot = parseArg();
            var bfrac = mEl('mfrac', null, { linethickness: '0' });
            bfrac.appendChild(top);
            bfrac.appendChild(bot);
            return {
              node: wrapRow([mEl('mo', '('), bfrac, mEl('mo', ')')]),
              underOver: false
            };
          }

          if (cmd === 'sqrt') {
            var deg = parseOptionalBracket();
            var rad = parseArg();
            if (deg) {
              var mroot = mEl('mroot');
              mroot.appendChild(rad);
              mroot.appendChild(deg);
              return { node: mroot, underOver: false };
            }
            var msqrt = mEl('msqrt');
            msqrt.appendChild(rad);
            return { node: msqrt, underOver: false };
          }

          if (cmd === 'left') {
            var leftDelim = readDelimiter();
            var body = parseList(function (tok) { return tok.type === 'cmd' && tok.val === 'right'; });
            var rightDelim = '';
            if (peek() && peek().type === 'cmd' && peek().val === 'right') {
              consume();
              rightDelim = readDelimiter();
            }
            var parts = [];
            if (leftDelim) parts.push(mEl('mo', leftDelim, { stretchy: 'true' }));
            for (var bi = 0; bi < body.length; bi++) parts.push(body[bi]);
            if (rightDelim) parts.push(mEl('mo', rightDelim, { stretchy: 'true' }));
            return { node: wrapRow(parts), underOver: false };
          }

          if (cmd === 'begin') {
            var env = readRawTextGroup();
            return { node: parseEnvironment(env), underOver: false };
          }

          if (cmd === 'text' || cmd === 'textrm' || cmd === 'textbf') {
            var txt = readRawTextGroup();
            var mtext = mEl('mtext', txt);
            if (cmd === 'textbf') mtext.setAttribute('mathvariant', 'bold');
            return { node: mtext, underOver: false };
          }

          if (cmd === 'mathrm' || cmd === 'operatorname') {
            var rmTxt = readRawTextGroup();
            return { node: mEl('mi', rmTxt, { mathvariant: 'normal' }), underOver: false };
          }

          if (cmd === 'mathbf' || cmd === 'boldsymbol') {
            var bfNode = parseArg();
            var bfWrap = mEl('mstyle', null, { mathvariant: 'bold' });
            bfWrap.appendChild(bfNode);
            return { node: bfWrap, underOver: false };
          }

          if (cmd === 'mathbb') {
            var bbKey = readRawTextGroup().trim();
            return { node: mEl('mi', BLACKBOARD[bbKey] || bbKey), underOver: false };
          }

          if (cmd === 'mathcal') {
            var calTxt = readRawTextGroup().trim();
            return { node: mEl('mi', calTxt, { mathvariant: 'script' }), underOver: false };
          }

          if (ACCENTS[cmd]) {
            var baseArg = parseArg();
            var mover = mEl('mover');
            mover.appendChild(baseArg);
            mover.appendChild(mEl('mo', ACCENTS[cmd]));
            return { node: mover, underOver: false };
          }

          if (SPACES[cmd] !== undefined) {
            return { node: mEl('mtext', SPACES[cmd]), underOver: false };
          }

          if (FUNCTIONS[cmd]) {
            var isLimLike = !!UNDER_OVER_OPS[cmd];
            return {
              node: mEl('mi', FUNCTIONS[cmd], { mathvariant: 'normal' }),
              underOver: isLimLike && displayMode
            };
          }

          if (GREEK_AND_SYMBOLS[cmd]) {
            return { node: mEl('mi', GREEK_AND_SYMBOLS[cmd]), underOver: false };
          }

          if (OPERATORS[cmd]) {
            var isBigOp = !!UNDER_OVER_OPS[cmd];
            return {
              node: mEl('mo', OPERATORS[cmd]),
              underOver: isBigOp && displayMode
            };
          }

          if (DELIM_MAP[cmd] !== undefined) {
            return { node: mEl('mo', DELIM_MAP[cmd]), underOver: false };
          }

          if (cmd === 'displaystyle' || cmd === 'textstyle' || cmd === 'limits' || cmd === 'nolimits') {
            return parseAtom();
          }

          return { node: mEl('mi', cmd), underOver: false };
        }

        consume();
        var ch = t.val;
        if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
          return { node: mEl('mi', ch), underOver: false };
        }
        return { node: mEl('mo', ch), underOver: false };
      }

      function parseScriptedAtom() {
        var baseObj = parseAtom();
        if (!baseObj) return null;

        var base = baseObj.node;
        var useUnderOver = baseObj.underOver;
        var sub = null;
        var sup = null;

        while (peek()) {
          var nt = peek();
          if (nt.type === '_' && !sub) {
            consume();
            sub = parseArg();
          } else if (nt.type === '^' && !sup) {
            consume();
            sup = parseArg();
          } else if (nt.type === 'prime' && !sup) {
            consume();
            sup = mEl('mo', nt.val);
          } else if (nt.type === 'cmd' && nt.val === 'limits') {
            consume();
            useUnderOver = true;
          } else if (nt.type === 'cmd' && nt.val === 'nolimits') {
            consume();
            useUnderOver = false;
          } else {
            break;
          }
        }

        if (sub && sup) {
          var both = mEl(useUnderOver ? 'munderover' : 'msubsup');
          both.appendChild(base);
          both.appendChild(sub);
          both.appendChild(sup);
          return both;
        }
        if (sub) {
          var subNode = mEl(useUnderOver ? 'munder' : 'msub');
          subNode.appendChild(base);
          subNode.appendChild(sub);
          return subNode;
        }
        if (sup) {
          var supNode = mEl(useUnderOver ? 'mover' : 'msup');
          supNode.appendChild(base);
          supNode.appendChild(sup);
          return supNode;
        }
        return base;
      }

      function parseList(stopFn) {
        var list = [];
        while (pos < tokens.length) {
          var cur = peek();
          if (stopFn && stopFn(cur)) break;
          if (cur.type === '^' || cur.type === '_') {
            consume();
            var orphanTarget = parseArg();
            var dummy = mEl(cur.type === '^' ? 'msup' : 'msub');
            dummy.appendChild(mEl('mrow'));
            dummy.appendChild(orphanTarget);
            list.push(dummy);
            continue;
          }
          var item = parseScriptedAtom();
          if (!item) break;
          list.push(item);
        }
        return list;
      }

      var mathEl = mEl('math', null, {
        display: displayMode ? 'block' : 'inline'
      });
      var children = parseList(null);
      var mrow = wrapRow(children);
      mathEl.appendChild(mrow);
      return mathEl;
    } catch (err) {
      var fallback = document.createElement('code');
      fallback.className = 'math-fallback';
      fallback.textContent = latex;
      return fallback;
    }
  }

  /**
   * 扫描单段文本中的 `code`、$$block math$$、$inline math$、**bold** 与换行，安全写入 DOM 容器
   */
  function appendRichContent(container, text) {
    if (!text) return;
    var str = String(text);
    var i = 0;
    var n = str.length;
    var plainStart = 0;

    function flushPlain(endIdx) {
      if (endIdx <= plainStart) return;
      var chunk = str.slice(plainStart, endIdx);
      appendPlainWithBoldAndBreaks(container, chunk);
    }

    while (i < n) {
      // 1. 行内代码 `...`
      if (str[i] === '`') {
        var codeEnd = str.indexOf('`', i + 1);
        if (codeEnd !== -1) {
          flushPlain(i);
          var codeEl = document.createElement('code');
          codeEl.className = 'inline-code';
          codeEl.textContent = str.slice(i + 1, codeEnd);
          container.appendChild(codeEl);
          i = codeEnd + 1;
          plainStart = i;
          continue;
        }
      }

      // 2. 转义美元符号 \$
      if (str[i] === '\\' && i + 1 < n && str[i + 1] === '$') {
        flushPlain(i);
        container.appendChild(document.createTextNode('$'));
        i += 2;
        plainStart = i;
        continue;
      }

      // 3. 独行公式 $$...$$
      if (str[i] === '$' && i + 1 < n && str[i + 1] === '$') {
        var blockEnd = str.indexOf('$$', i + 2);
        if (blockEnd !== -1) {
          flushPlain(i);
          var blockLatex = str.slice(i + 2, blockEnd).trim();
          var blockWrap = document.createElement('div');
          blockWrap.className = 'math-display-wrap';
          blockWrap.appendChild(parseLatexToMathML(blockLatex, true));
          container.appendChild(blockWrap);
          i = blockEnd + 2;
          plainStart = i;
          continue;
        }
      }

      // 4. 行内公式 $...$
      if (str[i] === '$') {
        var j = i + 1;
        var foundEnd = -1;
        while (j < n) {
          if (str[j] === '\\' && j + 1 < n) {
            j += 2;
            continue;
          }
          if (str[j] === '\n') break;
          if (str[j] === '$') {
            foundEnd = j;
            break;
          }
          j++;
        }
        if (foundEnd !== -1 && foundEnd > i + 1) {
          flushPlain(i);
          var inlineLatex = str.slice(i + 1, foundEnd).trim();
          var inlineWrap = document.createElement('span');
          inlineWrap.className = 'math-inline-wrap';
          inlineWrap.appendChild(parseLatexToMathML(inlineLatex, false));
          container.appendChild(inlineWrap);
          i = foundEnd + 1;
          plainStart = i;
          continue;
        }
      }

      i++;
    }
    flushPlain(n);
  }

  function appendPlainWithBoldAndBreaks(container, chunk) {
    var boldRegex = /\*\*([^*]+)\*\*/g;
    var lastIdx = 0;
    var match;
    while ((match = boldRegex.exec(chunk)) !== null) {
      if (match.index > lastIdx) {
        appendTextWithLineBreaks(container, chunk.slice(lastIdx, match.index));
      }
      var strong = document.createElement('strong');
      appendTextWithLineBreaks(strong, match[1]);
      container.appendChild(strong);
      lastIdx = match.index + match[0].length;
    }
    if (lastIdx < chunk.length) {
      appendTextWithLineBreaks(container, chunk.slice(lastIdx));
    }
  }

  function appendTextWithLineBreaks(container, txt) {
    var lines = txt.split('\n');
    for (var i = 0; i < lines.length; i++) {
      if (i > 0) container.appendChild(document.createElement('br'));
      if (lines[i].length > 0) {
        container.appendChild(document.createTextNode(lines[i]));
      }
    }
  }

  /**
   * 渲染结构化答案解析（自动识别【破题】、【步骤】/①②③、【避坑】，拒绝一坨文字墙）
   */
  function renderStructuredExplanation(container, rawExplanation) {
    container.textContent = '';
    if (!rawExplanation || !String(rawExplanation).trim()) {
      var emptyTip = document.createElement('p');
      emptyTip.className = 'exp-plain-line muted-text';
      emptyTip.textContent = '本题暂无详细文字解析，请对照上方标绿的正确答案核对。';
      container.appendChild(emptyTip);
      return;
    }

    var text = String(rawExplanation).replace(/\r\n/g, '\n').trim();
    var hasMarkers = /【(破题|步骤|避坑|思路|解析|易错)】/.test(text);

    if (!hasMarkers) {
      var paragraphs = splitStepsPreservingDisplayMath(text);
      for (var p = 0; p < paragraphs.length; p++) {
        var line = paragraphs[p].trim();
        if (!line) continue;
        var pEl = document.createElement('div');
        pEl.className = 'exp-step-item';
        appendRichContent(pEl, line);
        container.appendChild(pEl);
      }
      return;
    }

    // 按 【破题】 / 【步骤】 / 【避坑】 切分
    var sectionRegex = /【(破题|思路|步骤|解析|避坑|易错)】/g;
    var sections = [];
    var lastPos = 0;
    var currentTag = null;
    var m;

    while ((m = sectionRegex.exec(text)) !== null) {
      if (m.index > lastPos) {
        var prevBody = text.slice(lastPos, m.index).trim();
        if (prevBody) {
          sections.push({ tag: currentTag || '步骤', body: prevBody });
        }
      }
      currentTag = m[1];
      lastPos = m.index + m[0].length;
    }
    var tailBody = text.slice(lastPos).trim();
    if (tailBody) {
      sections.push({ tag: currentTag || '步骤', body: tailBody });
    }

    for (var s = 0; s < sections.length; s++) {
      var sec = sections[s];
      var block = document.createElement('div');
      var typeClass = 'steps';
      var labelText = '推导步骤';

      if (sec.tag === '破题' || sec.tag === '思路') {
        typeClass = 'idea';
        labelText = '💡 破题思路';
      } else if (sec.tag === '避坑' || sec.tag === '易错') {
        typeClass = 'pitfall';
        labelText = '⚠️ 易错避坑';
      } else {
        typeClass = 'steps';
        labelText = '📝 详细过程';
      }

      block.className = 'exp-section exp-section-' + typeClass;

      var badge = document.createElement('div');
      badge.className = 'exp-section-label';
      badge.textContent = labelText;
      block.appendChild(badge);

      var bodyWrap = document.createElement('div');
      bodyWrap.className = 'exp-section-body';

      if (typeClass === 'steps') {
        // 将多行或带 ① ② ③ 的步骤拆成独立条目，保证复杂的推导也层次清爽
        var stepLines = splitStepsPreservingDisplayMath(sec.body);
        for (var k = 0; k < stepLines.length; k++) {
          var sItem = document.createElement('div');
          sItem.className = 'exp-step-item';
          appendRichContent(sItem, stepLines[k]);
          bodyWrap.appendChild(sItem);
        }
      } else {
        appendRichContent(bodyWrap, sec.body);
      }

      block.appendChild(bodyWrap);
      container.appendChild(block);
    }
  }

  /**
   * 拆分步骤文本行，但确保不把跨行的 $$...$$ 块公式从中间劈断
   */
  function splitStepsPreservingDisplayMath(bodyText) {
    var rawLines = bodyText.split('\n');
    var result = [];
    var buffer = [];
    var inDisplayMath = false;

    for (var i = 0; i < rawLines.length; i++) {
      var line = rawLines[i].trim();
      if (!line) continue;

      var dollarPairs = (line.match(/\$\$/g) || []).length;
      if (inDisplayMath) {
        buffer.push(line);
        if (dollarPairs % 2 === 1) {
          inDisplayMath = false;
        }
        continue;
      }

      // 如果新的一行以 ①~⑩ 或 "第X步" 或 "1." 开头，且缓冲区已有内容，则先刷出上一条
      var isNewStepHeader = /^([①②③④⑤⑥⑦⑧⑨⑩]|第[一二三四五六七八九十\d]+步|\d+[\.、\)])/.test(line);
      if (isNewStepHeader && buffer.length > 0) {
        result.push(buffer.join('\n'));
        buffer = [line];
      } else if (buffer.length > 0 && line.indexOf('$$') === 0) {
        // 紧跟在某步文字下方的独行公式归入同一步骤卡片内，阅读连贯性最好
        buffer.push(line);
      } else if (buffer.length === 0) {
        buffer.push(line);
      } else {
        // 普通换行也归入独立行，除非上一行刚结束公式合并在同一步
        var prevHasStepNum = /^([①②③④⑤⑥⑦⑧⑨⑩]|第[一二三四五六七八九十\d]+步)/.test(buffer[0]);
        if (prevHasStepNum) {
          buffer.push(line);
        } else {
          result.push(buffer.join('\n'));
          buffer = [line];
        }
      }

      if (dollarPairs % 2 === 1) {
        inDisplayMath = !inDisplayMath;
      }
    }
    if (buffer.length > 0) {
      result.push(buffer.join('\n'));
    }
    return result;
  }

  window.MathRenderer = {
    renderRichText: function (el, text) {
      el.textContent = '';
      appendRichContent(el, text);
    },
    appendRichContent: appendRichContent,
    renderStructuredExplanation: renderStructuredExplanation,
    parseLatexToMathML: parseLatexToMathML
  };
})();
