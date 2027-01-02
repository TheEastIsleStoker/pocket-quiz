import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  appendRichBlocks, renderChoiceExplanation, renderMathToHtml, renderStructuredExplanation, safeImageSrc
} from '../src/renderer/math-engine';

type MutableGlobal = { window?: unknown };

const globalRef = globalThis as unknown as MutableGlobal;

afterEach(() => {
  vi.unstubAllGlobals();
  delete globalRef.window;
});

describe('renderMathToHtml', () => {
  it('没有 window 时降级为纯文本并做 HTML 转义', () => {
    const result = renderMathToHtml(`a & b < c > d " e ' f`);

    expect(result.engine).toBe('text');
    expect(result.html).toBe('a &amp; b &lt; c &gt; d &quot; e &#39; f');
  });

  it('注入假 KaTeX 时走 katex 引擎并使用固定安全参数', () => {
    const received: { expr: string; opts: unknown }[] = [];
    globalRef.window = {
      katex: {
        renderToString: (expr: string, opts?: object) => {
          received.push({ expr, opts });
          return '<span class="katex">x</span>';
        }
      }
    };

    const result = renderMathToHtml('x^2');

    expect(result.engine).toBe('katex');
    expect(result.html).toBe('<span class="katex">x</span>');
    expect(received).toHaveLength(1);
    expect(received[0].expr).toBe('x^2');
    expect(received[0].opts).toEqual({
      trust: false,
      strict: false,
      throwOnError: false,
      output: 'html',
      displayMode: false
    });
  });

  it('行间公式把 displayMode:true 传给 KaTeX，同时保持 trust:false', () => {
    const received: { opts: unknown }[] = [];
    globalRef.window = {
      katex: {
        renderToString: (_expr: string, opts?: object) => {
          received.push({ opts });
          return '<span class="katex-display">x</span>';
        }
      }
    };

    const result = renderMathToHtml('a+b', { displayMode: true });

    expect(result.engine).toBe('katex');
    expect(received[0].opts).toEqual({
      trust: false,
      strict: false,
      throwOnError: false,
      output: 'html',
      displayMode: true
    });
  });

  it('KaTeX 抛错时继续降级到 MathML', () => {
    globalRef.window = {
      katex: {
        renderToString: () => {
          throw new Error('boom');
        }
      },
      MathRenderer: {
        parseLatexToMathML: () => ({ outerHTML: '<math><mi>x</mi></math>' })
      }
    };

    const result = renderMathToHtml('x');

    expect(result.engine).toBe('mathml');
    expect(result.html).toBe('<math><mi>x</mi></math>');
  });

  it('只有 MathRenderer 时走 mathml 引擎', () => {
    globalRef.window = {
      MathRenderer: {
        parseLatexToMathML: () => ({ outerHTML: '<math><mi>y</mi></math>' })
      }
    };

    const result = renderMathToHtml('y');

    expect(result.engine).toBe('mathml');
    expect(result.html).toBe('<math><mi>y</mi></math>');
  });

  it('MathML 无法序列化时转义原公式，不能把节点文本当作 HTML', () => {
    globalRef.window = {
      MathRenderer: {
        parseLatexToMathML: () => ({ textContent: '<img src=x onerror=alert(1)>' })
      }
    };
    expect(renderMathToHtml('x<y')).toEqual({ engine: 'text', html: 'x&lt;y' });
  });

  it('KaTeX 与 MathRenderer 都缺席时输出转义后的纯文本', () => {
    globalRef.window = {};

    const result = renderMathToHtml('<script>alert(1)</script>');

    expect(result.engine).toBe('text');
    expect(result.html).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(result.html).not.toContain('<script>');
  });
});

describe('safeImageSrc', () => {
  it('保留应用内相对路径和 Base64 栅格图', () => {
    const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
    expect(safeImageSrc(' ./banks/images/图 1.PNG ')).toBe('./banks/images/图 1.PNG');
    expect(safeImageSrc('images/a%20b.webp')).toBe('images/a%20b.webp');
    expect(safeImageSrc(gif)).toBe(gif);
    expect(safeImageSrc(gif.replace('image/gif', 'image/jpg'))).toBe(gif.replace('image/gif', 'image/jpg'));
  });

  it.each([
    'https://example.org/p.png', 'http://example.org/p.png', '//example.org/p.png',
    '\\\\example.org\\p.png', '/\\example.org/p.png', 'file:///tmp/p.png', '/tmp/p.png',
    '../p.png', './banks/%2E%2e/%2e./p.png', '%2f%2fexample.org/p.png', 'a\nb.png',
    'javascript:alert(1)//p.png', 'images/p.svg', 'images/p.html?x=.png',
    'data:image/svg+xml;base64,PHN2Zy8+', 'data:image/avif;base64,PHN2Zy8+', 'data:image/png,abcd', 'data:image/png;base64,',
    'data:image/png;base64,A===', 'data:image/png;base64,abc!', 'data:image/png;base64,AAA'
  ])('拒绝外部请求、越界路径和非栅格或无效数据：%s', src => {
    expect(safeImageSrc(src)).toBeNull();
  });
});

// Node 环境下只记录公开渲染入口输出的元素和文本，不依赖浏览器布局。
class FakeElement {
  className = '';
  textContent = '';
  open?: boolean;
  children: FakeElement[] = [];
  constructor(public tagName: string) {}
  appendChild(child: FakeElement) { this.children.push(child); }
  text(): string { return this.textContent + this.children.map(child => child.text()).join(''); }
}

function renderNodes(render: (root: HTMLElement) => void): FakeElement[] {
  vi.stubGlobal('document', {
    createElement: (tagName: string) => new FakeElement(tagName),
    createTextNode: (textContent: string) => Object.assign(new FakeElement('#text'), { textContent })
  });
  const root = document.createElement('div');
  render(root);
  const nodes: FakeElement[] = [];
  const visit = (node: FakeElement) => {
    nodes.push(node);
    node.children.forEach(visit);
  };
  visit(root as unknown as FakeElement);
  return nodes;
}

function renderExplanation(raw: string): FakeElement[] {
  return renderNodes(root => renderStructuredExplanation(root, raw));
}

function explanation(raw: string) {
  const nodes = renderExplanation(raw);
  return (name: string) => nodes.filter(node => node.className.split(' ').includes(name)).map(node => node.text());
}

describe('appendRichBlocks', () => {
  it('空行分段，连续项目共用列表，保留单换行、富文本和原始 HTML 字面量', () => {
    const [root] = renderNodes(el => appendRichBlocks(el,
      '甲\n乙\n\n\n**丙**\n- $x$\n• `- 条目`\n<img src=x>\n\n- 末项'));
    expect(root.children.map(node => node.className)).toEqual([
      'exp-para', 'exp-para', 'exp-list', 'exp-para', 'exp-list'
    ]);
    const [first, second, list, last] = root.children;
    expect(first.children.map(node => node.tagName)).toEqual(['#text', 'br', '#text']);
    expect(second.children[0].tagName).toBe('strong');
    expect(list.tagName).toBe('ul');
    expect(list.children.map(node => [node.tagName, node.className, node.children[0].className, node.text()]))
      .toEqual([['li', 'exp-list-item', 'math-inline-wrap', 'x'], ['li', 'exp-list-item', 'inline-code', '- 条目']]);
    expect(last.children[0]).toMatchObject({ tagName: '#text', textContent: '<img src=x>' });
  });

  it('独行公式跨空行和项目符号仍为一个块，不产生空段落', () => {
    const [root] = renderNodes(el => appendRichBlocks(el, '\n前文\n$$a\n\n- b$$\n\n后文\n'));
    expect(root.children.map(node => [node.className, node.text()])).toEqual([
      ['exp-para', '前文'], ['math-display-wrap', 'a\n\n- b'], ['exp-para', '后文']
    ]);
  });
});

describe('renderChoiceExplanation', () => {
  it('默认展示标准解答，分析仅折叠一次，思路和避坑正文均分段或列项', () => {
    const nodes = renderNodes(el => renderChoiceExplanation(el, {
      solution: ' 由 $x=1$ 得解。\n\n选 B。 ',
      explanation: '【思路】代入\n\n验算【避坑】- 检查符号\n• 核对范围【易错】漏根'
    }));
    const [standard, toggle] = nodes[0].children;
    expect(standard.className).toBe('exp-standard-solution');
    expect(standard.children.map(node => node.text())).toEqual(['由 x=1 得解。', '选 B。']);
    expect(nodes.filter(node => node.tagName === 'details')).toEqual([toggle]);
    expect(toggle).toMatchObject({ className: 'exp-detail-toggle', open: false });
    const [summary, body] = toggle.children;
    expect(summary).toMatchObject({
      tagName: 'summary', className: 'exp-detail-summary', textContent: '💡 思路点拨与易错分析'
    });
    expect(body.className).toBe('exp-detail-body');
    expect(body.children.map(section => section.children[0].text())).toEqual([
      '💡 思路点拨', '⚠️ 易错避坑', '⚠️ 易错点'
    ]);
    expect(body.children[0].children[1].children.map(node => node.className)).toEqual(['exp-para', 'exp-para']);
    expect(body.children[1]).toMatchObject({ tagName: 'div', className: 'exp-section exp-section-pitfall' });
    expect(body.children[1].children[1].children[0].className).toBe('exp-list');
  });

  it('双层解析里无标记的分析按富文本块渲染，列项是 ul.exp-list > li.exp-list-item', () => {
    const nodes = renderNodes(el => renderChoiceExplanation(el, {
      solution: '选 B。',
      explanation: '先看已知条件\n\n- 代入验证\n• 核对范围\n\n最后作答'
    }));
    const body = nodes.filter(node => node.className === 'exp-detail-body');
    expect(body).toHaveLength(1);
    const [para, list, tail] = body[0].children;
    expect([para.className, list.className, tail.className]).toEqual(['exp-para', 'exp-list', 'exp-para']);
    expect(list.tagName).toBe('ul');
    expect(list.children.map(node => [node.tagName, node.className, node.text()]))
      .toEqual([['li', 'exp-list-item', '代入验证'], ['li', 'exp-list-item', '核对范围']]);
    // 列表项不得退化成带字面 `- ` / `• ` 的步骤行。
    expect(body[0].text()).toBe('先看已知条件代入验证核对范围最后作答');
    expect(nodes.some(node => node.className.split(' ').includes('exp-step-item'))).toBe(false);
  });

  it('只有标准解答时不显示空分析', () => {
    const [root] = renderNodes(el => renderChoiceExplanation(el, { solution: '解答', explanation: ' \n' }));
    expect(root.children.map(node => node.className)).toEqual(['exp-standard-solution']);
    expect(root.text()).toBe('解答');
  });

  it.each([undefined, '  '])('无标准解答时保持原分区和折叠行为：%s', solution => {
    const [root] = renderNodes(el => renderChoiceExplanation(el, {
      solution, explanation: '【破题】代入【易错】漏解'
    }));
    expect(root.children.map(node => node.children[0].text())).toEqual(['💡 破题思路', '⚠️ 易错点']);
    expect(root.children[1]).toMatchObject({ tagName: 'details', open: false });
  });
});

describe('renderStructuredExplanation', () => {
  it('只在行内公式、代码和转义文字之外识别分区标记', () => {
    const output = explanation('【步骤】$x=\\text{【思路】}$ `【解析】$$` \\【易错】【避坑】别漏解');
    expect(output('exp-section')).toHaveLength(2);
    expect(output('exp-section-body')).toEqual(['x=\\text{【思路】} 【解析】$$ 【易错】', '别漏解']);
    expect(output('math-inline-wrap')).toEqual(['x=\\text{【思路】}']);
    expect(output('inline-code')).toEqual(['【解析】$$']);
  });

  it('跨行公式中被转义的美元号不结束公式，也不让内部步骤和分区标记生效', () => {
    const output = explanation('【步骤】①化简\n$$a=\\$$\n②\\text{【思路】}\n+b$$\n②核对');
    expect(output('math-display-wrap')).toEqual(['a=\\$$\n②\\text{【思路】}\n+b']);
    expect(output('exp-step-item')).toHaveLength(2);
    expect(output('exp-step-item')[1]).toBe('②核对');
    expect(output('exp-section')).toHaveLength(1);
  });

  it('成对反斜杠不转义结束符，未闭合的块公式也不会吞掉后面的分区', () => {
    const output = explanation('$$x\\\\$$【思路】$$未结束【避坑】结束');
    expect(output('math-display-wrap')).toEqual(['x\\\\']);
    expect(output('exp-section-body')).toEqual(['x\\\\', '$$未结束', '结束']);
  });

  it('【避坑】渲染成默认折叠的 details + summary，正文仍在 exp-section-body 里', () => {
    const nodes = renderExplanation('【思路】先求导；【避坑】别漏定义域');
    const details = nodes.filter(node => node.tagName === 'details');
    expect(details).toHaveLength(1);
    expect(details[0].className.split(' ')).toEqual([
      'exp-section', 'exp-section-pitfall', 'exp-pitfall-toggle'
    ]);
    expect(details[0].open).toBe(false);

    const [summary, body] = details[0].children;
    expect(summary.tagName).toBe('summary');
    expect(summary.className).toBe('exp-section-label');
    expect(summary.textContent).toBe('⚠️ 易错避坑（点击查看）');
    expect(body.className).toBe('exp-section-body');
    expect(body.text()).toBe('别漏定义域');
  });

  it('超长步骤只在公式和行内代码之外的中文分号处拆成子行', () => {
    const step = '①先把已知条件整理成关于参数的标准形式并写出约束；' +
      '再把 $f(x)=\\begin{cases}x；1\\end{cases}$ 与 `a；b` 代入原式化简；' +
      '最后结合定义域逐项检验解的合理性与唯一性并给出结论';
    expect(step.length).toBeGreaterThan(95);

    const nodes = renderExplanation(`【步骤】${step}`);
    const sublines = nodes.filter(node => node.className.split(' ').includes('exp-subline'));
    expect(sublines.map(node => node.text())).toEqual([
      '①先把已知条件整理成关于参数的标准形式并写出约束；',
      '再把 f(x)=\\begin{cases}x；1\\end{cases} 与 a；b 代入原式化简；',
      '最后结合定义域逐项检验解的合理性与唯一性并给出结论'
    ]);
    // 公式与行内代码里的分号不得被当成断点：整体落在同一个子行内。
    expect(nodes.filter(node => node.className === 'math-inline-wrap').map(node => node.text()))
      .toEqual(['f(x)=\\begin{cases}x；1\\end{cases}']);
    expect(nodes.filter(node => node.className === 'inline-code').map(node => node.text()))
      .toEqual(['a；b']);
    // 拆分不丢字：步骤条目的文本与原文逐字一致。
    expect(nodes.filter(node => node.className === 'exp-step-item').map(node => node.text())).toEqual([
      '①先把已知条件整理成关于参数的标准形式并写出约束；' +
      '再把 f(x)=\\begin{cases}x；1\\end{cases} 与 a；b 代入原式化简；' +
      '最后结合定义域逐项检验解的合理性与唯一性并给出结论'
    ]);
  });

  it('加粗跨度里的中文分号不会把 **粗体** 劈进两个子行', () => {
    const head = '①先把已知条件整理成关于参数的标准形式并写出约束，同时核对题目给出的单位是否一致；';
    const mid = '再结合**加粗前；加粗后**这一关键结论代入原式化简，并整理出最终表达式；';
    const tail = '最后结合定义域逐项检验解的合理性与唯一性，确认无误后给出最终结论';
    const step = head + mid + tail;
    expect(step.length).toBeGreaterThan(95);

    const nodes = renderExplanation(`【步骤】${step}`);
    expect(nodes.filter(node => node.tagName === 'strong').map(node => node.text()))
      .toEqual(['加粗前；加粗后']);
    const sublines = nodes.filter(node => node.className.split(' ').includes('exp-subline'));
    expect(sublines.map(node => node.text())).toEqual([
      head,
      '再结合加粗前；加粗后这一关键结论代入原式化简，并整理出最终表达式；',
      tail
    ]);
    expect(sublines.some(node => node.text().includes('**'))).toBe(false);
  });

  it('短步骤不拆子行，过短的分句并回相邻分句', () => {
    expect(explanation('【步骤】①化简；②核对')('exp-subline')).toHaveLength(0);

    const withShortClause = '①' + '甲'.repeat(60) + '；乙；' + '丙'.repeat(40);
    expect(withShortClause.length).toBeGreaterThan(95);
    const sublines = explanation(`【步骤】${withShortClause}`)('exp-subline');
    expect(sublines).toEqual([
      '①' + '甲'.repeat(60) + '；乙；',
      '丙'.repeat(40)
    ]);
    expect(sublines.every(text => text.trim().length >= 12)).toBe(true);
  });
});
