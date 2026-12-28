import { describe, it, expect } from 'vitest';
import rawBank from '../banks/高等数学综合题库.json?raw';
import {
  repairLatexEscapesInJson,
  parseBankJsonSafely,
  tryParseBankJson,
  detectControlArtifacts,
  validateLatexBraces,
} from '../src/domain/json-repair';

/** 单个反斜杠（TS 源码里写两个） */
const BS = '\\';

interface SampleBank {
  title?: string;
  questions: Array<{ id: string; stem: string }>;
}

describe('repairLatexEscapesInJson', () => {
  it('修复单反斜杠的 \\frac，并还原出正确的 LaTeX 语义', () => {
    const broken = '{"a":"求 ' + BS + 'frac{1}{2} 的值"}';
    const fixed = repairLatexEscapesInJson(broken);

    expect(fixed).toBe('{"a":"求 ' + BS + BS + 'frac{1}{2} 的值"}');
    const parsed = JSON.parse(fixed) as { a: string };
    expect(parsed.a).toBe('求 ' + BS + 'frac{1}{2} 的值');
  });

  it('修复各类 LaTeX 命令，且能被 JSON.parse 还原', () => {
    const commands = [
      'beta', 'times', 'to', 'tan', 'tanh', 'right', 'neq', 'nabla', 'big',
      'alpha', 'frac', 'sin', 'lim', 'int', 'sqrt', 'pi', 'lambda', 'forall',
      'begin', 'bar', 'binom', 'text', 'theta', 'rho', 'rightarrow', 'neg',
      'nu', 'notin', 'nsubseteq', 'nexists', 'tfrac', 'underline',
    ];

    for (const command of commands) {
      const broken = '{"a":"' + BS + command + ' x"}';
      const fixed = repairLatexEscapesInJson(broken);
      expect(fixed, command).toBe('{"a":"' + BS + BS + command + ' x"}');
      const parsed = JSON.parse(fixed) as { a: string };
      expect(parsed.a, command).toBe(BS + command + ' x');
    }
  });

  it('不误伤合法的 JSON 转义（\\n \\t \\" \\uXXXX）', () => {
    const source = '{"a":"第一行' + BS + 'n第二行","b":"列' + BS + 't值","c":"引号' + BS + '"结束","d":"' + BS + 'u0041"}';
    const fixed = repairLatexEscapesInJson(source);

    expect(fixed).toBe(source);
    const parsed = JSON.parse(fixed) as { a: string; b: string; c: string; d: string };
    expect(parsed.a).toBe('第一行\n第二行');
    expect(parsed.b).toBe('列\t值');
    expect(parsed.c).toBe('引号"结束');
    expect(parsed.d).toBe('A');
  });

  it('把字符串内部的裸控制字符转成 JSON 转义序列', () => {
    const source = '{"a":"x' + '\u000c' + 'y","b":"z' + '\u0008' + 'w"}';
    const fixed = repairLatexEscapesInJson(source);

    expect(fixed).toBe('{"a":"x' + BS + 'fy","b":"z' + BS + 'bw"}');
    const parsed = JSON.parse(fixed) as { a: string; b: string };
    expect(parsed.a).toBe('x\u000cy');
    expect(parsed.b).toBe('z\u0008w');
  });

  it('不改动字符串外面的任何字符', () => {
    const source = '{ "a" : "x" , "b" : [ 1 , 2 ] }';
    expect(repairLatexEscapesInJson(source)).toBe(source);
  });

  it('对真实样本题库幂等', () => {
    const once = repairLatexEscapesInJson(rawBank);
    const twice = repairLatexEscapesInJson(once);

    expect(twice).toBe(once);
    expect(once).toBe(rawBank);
    expect(JSON.parse(once)).toEqual(JSON.parse(rawBank));
  });
});

describe('parseBankJsonSafely', () => {
  it('解析真实样本题库：342 道题且 LaTeX 语义完好', () => {
    const bank = parseBankJsonSafely<SampleBank>(rawBank);

    expect(bank.questions).toHaveLength(342);
    expect(bank.questions[0]?.id).toBe('Q001');
    const stems = bank.questions.map((q) => q.stem);
    expect(stems.some((stem) => stem.includes(BS + 'frac'))).toBe(true);
    expect(stems.some((stem) => stem.includes(BS + 'to'))).toBe(true);
    // 题干里不应残留被吃掉的控制字符
    expect(stems.some((stem) => stem.includes('\u000c') || stem.includes('\u0008'))).toBe(false);
  });

  it('修复单反斜杠损坏的题库文本', () => {
    const broken = '{"questions":[{"stem":"求 ' + BS + 'frac{1}{2}"}]}';
    const bank = parseBankJsonSafely<SampleBank>(broken);

    expect(bank.questions[0]?.stem).toBe('求 ' + BS + 'frac{1}{2}');
  });

  it('修复会被解析成换行/回车的损坏（\\to \\right \\neq）', () => {
    const broken = '{"questions":[{"stem":"当 ' + BS + 'to ' + BS + 'infty 时"}]}';
    const bank = parseBankJsonSafely<SampleBank>(broken);

    expect(bank.questions[0]?.stem).toBe('当 ' + BS + 'to ' + BS + 'infty 时');
  });

  it('忽略 BOM 与首尾空白', () => {
    const bank = parseBankJsonSafely<SampleBank>('\uFEFF  ' + rawBank + '  \n');
    expect(bank.questions).toHaveLength(342);
  });

  it('解析失败时抛出带中文说明与行号的错误', () => {
    expect(() => parseBankJsonSafely('这不是 JSON')).toThrow(/题库 JSON 解析失败/);
    expect(() => parseBankJsonSafely('这不是 JSON')).toThrow(/第 \d+ 行附近/);
  });
});

describe('tryParseBankJson', () => {
  it('正常题库返回未修复的结果', () => {
    const result = tryParseBankJson<SampleBank>(rawBank);

    expect(result.data.questions).toHaveLength(342);
    expect(result.repaired).toBe(false);
    expect(result.artifacts).toEqual([]);
  });

  it('损坏题库返回修复后的结果并标记 repaired', () => {
    const broken = '{"questions":[{"stem":"' + BS + 'beta"}]}';
    const result = tryParseBankJson<SampleBank>(broken);

    expect(result.data.questions[0]?.stem).toBe(BS + 'beta');
    expect(result.repaired).toBe(true);
  });

  it('解析失败时 data 为 undefined，失败原因写入 artifacts', () => {
    const result = tryParseBankJson('完全不是 JSON');

    expect(result.data).toBeUndefined();
    expect(result.artifacts.length).toBeGreaterThan(0);
    expect(result.artifacts[0]).toContain('题库 JSON 解析失败');
  });
});

describe('detectControlArtifacts', () => {
  it('识别出真实的 formfeed / backspace 控制字符', () => {
    expect(detectControlArtifacts('x' + '\u000c' + 'y')).toContain(BS + 'f');
    expect(detectControlArtifacts('x' + '\u0008' + 'y')).toContain(BS + 'b');
    expect(detectControlArtifacts('x' + '\u0009' + 'abc')).toContain(BS + 't');
  });

  it('识别出 JSON 里被写坏的 LaTeX 命令', () => {
    const broken = '{"a":"求 ' + BS + 'frac{1}{2}","b":"' + BS + 'beta"}';
    const artifacts = detectControlArtifacts(broken);

    expect(artifacts).toContain(BS + 'f');
    expect(artifacts).toContain(BS + 'b');
  });

  it('对正常的 LaTeX 文本不误报', () => {
    expect(detectControlArtifacts('求 $' + BS + 'frac{1}{2}$ 的值')).toEqual([]);
    expect(detectControlArtifacts('$' + BS + 'beta$')).toEqual([]);
  });

  it('对真实样本题库不误报', () => {
    expect(detectControlArtifacts(rawBank)).toEqual([]);
  });
});

describe('validateLatexBraces', () => {
  it('判定平衡的花括号', () => {
    const result = validateLatexBraces('$' + BS + 'frac{1}{2}$');

    expect(result.balanced).toBe(true);
    expect(result.openCount).toBe(2);
    expect(result.closeCount).toBe(2);
  });

  it('判定不平衡的花括号', () => {
    const result = validateLatexBraces('${1}{2');

    expect(result.balanced).toBe(false);
    expect(result.openCount).toBe(2);
    expect(result.closeCount).toBe(1);
  });

  it('右括号先于左括号出现时判定为不平衡', () => {
    expect(validateLatexBraces('}{').balanced).toBe(false);
  });

  it('忽略被转义的花括号', () => {
    const result = validateLatexBraces(BS + '{ x ' + BS + '}');

    expect(result.balanced).toBe(true);
    expect(result.openCount).toBe(0);
    expect(result.closeCount).toBe(0);
  });
});
