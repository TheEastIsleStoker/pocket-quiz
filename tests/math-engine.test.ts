import { describe, it, expect, afterEach, vi } from 'vitest';
import { renderMathToHtml, renderStructuredExplanation, safeImageSrc } from '../src/renderer/math-engine';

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
function explanation(raw: string) {
  class Element {
    className = '';
    textContent = '';
    children: Element[] = [];
    appendChild(child: Element) { this.children.push(child); }
    text(): string { return this.textContent + this.children.map(child => child.text()).join(''); }
  }
  vi.stubGlobal('document', {
    createElement: () => new Element(),
    createTextNode: (textContent: string) => Object.assign(new Element(), { textContent })
  });
  const root = document.createElement('div');
  renderStructuredExplanation(root, raw);
  const nodes: Element[] = [];
  const visit = (node: Element) => {
    nodes.push(node);
    node.children.forEach(visit);
  };
  visit(root as unknown as Element);
  return (name: string) => nodes.filter(node => node.className.split(' ').includes(name)).map(node => node.text());
}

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
});
