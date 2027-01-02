/**
 * 题库标准化与质检的单元测试。
 *
 * 覆盖：真实样本题库标准化、issues 保留、题号去重、选项/答案校验、
 * 多选模式推断、配图字段、重名消歧、质检告警、题目指纹。
 */

import { describe, it, expect } from 'vitest';
import rawBankJson from '../banks/高等数学综合题库.json?raw';

import {
  computeFingerprint,
  fnv1a64,
} from '../src/domain/fingerprint';
import {
  FORBIDDEN_JUMP_WORDS,
  disambiguateDuplicateBanks,
  inspectBankQuality,
  normalizeAndValidateBank,
} from '../src/domain/bank-normalizer';
import type { Bank, BankIssue } from '../src/types';

/* ==========================================================================
 * 测试夹具
 * ========================================================================== */

/** 真实样本题库（原始 JSON） */
const SAMPLE_RAW = JSON.parse(rawBankJson) as Record<string, unknown>;

/** 构造一道普通选择题 */
function choiceQuestion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'Q001',
    kind: 'choice',
    mode: 'single',
    originType: '选择题',
    category: '测试章节',
    tags: ['考点A'],
    sourceRef: '测试 第1题',
    stem: '若 $x+1=2$，则 $x=$（ ）',
    options: [
      { id: 'A', text: '0' },
      { id: 'B', text: '1' },
      { id: 'C', text: '2' },
      { id: 'D', text: '3' },
    ],
    correctOptionIds: ['B'],
    explanation: '由 $x+1=2$ 两边减 1 得 $x=1$。',
    ...overrides,
  };
}

/** 构造一个最小题库 */
function miniBank(
  questions: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    bankId: 'mini-bank',
    bankVersion: '1.0.0',
    subject: '测试科目',
    title: '测试题库',
    description: '用于单元测试',
    questions,
    ...extra,
  };
}

/* ==========================================================================
 * 指纹
 * ========================================================================== */

describe('fingerprint — fnv1a64', () => {
  it('返回 16 位小写 hex', () => {
    const hash = fnv1a64('hello');
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
  });

  it('相同输入得到相同结果，不同输入得到不同结果', () => {
    expect(fnv1a64('abc')).toBe(fnv1a64('abc'));
    expect(fnv1a64('abc')).not.toBe(fnv1a64('abd'));
  });

  it('空串返回 FNV-1a offset basis', () => {
    expect(fnv1a64('')).toBe('cbf29ce484222325');
  });

  it('匹配 FNV-1a 64 官方测试向量', () => {
    expect(fnv1a64('a')).toBe('af63dc4c8601ec8c');
    expect(fnv1a64('foobar')).toBe('85944171f73967e8');
  });

  it('按 UTF-8 字节计算，中文与 emoji 稳定', () => {
    expect(fnv1a64('数学')).toMatch(/^[0-9a-f]{16}$/);
    expect(fnv1a64('数学')).toBe(fnv1a64('数学'));
    expect(fnv1a64('😀')).toMatch(/^[0-9a-f]{16}$/);
  });
});

/* ==========================================================================
 * 真实样本题库
 * ========================================================================== */

describe('normalizeAndValidateBank — 真实样本题库', () => {
  const bank = normalizeAndValidateBank(
    SAMPLE_RAW,
    'banks/高等数学综合题库.json',
    'catalog',
  );

  it('标准化成功，得到 342 题', () => {
    expect(bank.questions).toHaveLength(342);
  });

  it('325 道选择题 + 17 道证明题', () => {
    const choice = bank.questions.filter((q) => q.kind === 'choice');
    const proof = bank.questions.filter((q) => q.kind === 'proof');
    expect(choice).toHaveLength(325);
    expect(proof).toHaveLength(17);
  });

  it('共 6 个章节', () => {
    const categories = new Set(bank.questions.map((q) => q.category));
    expect(categories.size).toBe(6);
  });

  it('每道题都按标准化后的完整内容写入新版指纹', () => {
    for (const q of bank.questions) {
      expect(q.fingerprint).toMatch(/^v2:[0-9a-f]{16}$/);
      expect(q.fingerprint).toBe(computeFingerprint(q));
    }
  });

  it('bankId / title / baseTitle / subject 正确', () => {
    expect(bank.bankId).toBe('higher-math-comprehensive-342');
    expect(bank.baseTitle).toBe('高等数学综合题库（29页全卷）');
    expect(bank.title).toBe(bank.baseTitle);
    expect(bank.subject).toBe('高等数学');
    expect(bank.source).toBe('catalog');
  });

  it('题目携带 bankId / bankTitle / orderIndex', () => {
    for (let i = 0; i < bank.questions.length; i++) {
      const q = bank.questions[i];
      expect(q.bankId).toBe(bank.bankId);
      expect(q.bankTitle).toBe(bank.title);
      expect(q.orderIndex).toBe(i);
    }
  });

  it('样本 issues 为空数组时保留为空数组', () => {
    expect(bank.issues).toEqual([]);
  });

  it('所有选择题都有非空解析与合法答案', () => {
    for (const q of bank.questions) {
      if (q.kind !== 'choice') continue;
      expect(q.explanation.length).toBeGreaterThan(0);
      expect(q.correctOptionIds.length).toBeGreaterThan(0);
      const ids = new Set(q.options.map((o) => o.id));
      for (const cid of q.correctOptionIds) {
        expect(ids.has(cid)).toBe(true);
      }
    }
  });
});

/* ==========================================================================
 * issues 保留
 * ========================================================================== */

describe('normalizeAndValidateBank — issues 保留', () => {
  it('字符串条目转成 legacy 警告', () => {
    const bank = normalizeAndValidateBank(
      miniBank([choiceQuestion()], { issues: ['题干与解析不匹配'] }),
      'mini.json',
    );
    expect(bank.issues).toHaveLength(1);
    const issue = bank.issues[0];
    expect(issue.code).toBe('legacy');
    expect(issue.message).toBe('题干与解析不匹配');
    expect(issue.severity).toBe('warning');
  });

  it('对象条目保留 code / message / questionId / severity', () => {
    const raw: BankIssue[] = [
      { code: 'missing_explanation', message: '缺解析', questionId: 'Q001', severity: 'error' },
      { code: 'other', message: '仅缺 severity', questionId: 'Q002' } as unknown as BankIssue,
    ];
    const bank = normalizeAndValidateBank(
      miniBank([choiceQuestion()], { issues: raw }),
      'mini.json',
    );
    expect(bank.issues).toHaveLength(2);
    expect(bank.issues[0]).toEqual({
      code: 'missing_explanation',
      message: '缺解析',
      questionId: 'Q001',
      severity: 'error',
    });
    expect(bank.issues[1].severity).toBe('warning');
    expect(bank.issues[1].questionId).toBe('Q002');
  });

  it('issues 非数组时忽略', () => {
    const bank = normalizeAndValidateBank(
      miniBank([choiceQuestion()], { issues: 'not-an-array' }),
      'mini.json',
    );
    expect(bank.issues).toEqual([]);
  });
});

/* ==========================================================================
 * 题号分配
 * ========================================================================== */

describe('normalizeAndValidateBank — 题号', () => {
  it('缺 id 时按序号补零生成 Q001 / Q002', () => {
    const bank = normalizeAndValidateBank(
      miniBank([
        choiceQuestion({ id: undefined }),
        choiceQuestion({ id: undefined, stem: '第二题' }),
      ]),
      'mini.json',
    );
    expect(bank.questions.map((q) => q.id)).toEqual(['Q001', 'Q002']);
  });

  it('重复 id 自动加 _2 后缀', () => {
    const bank = normalizeAndValidateBank(
      miniBank([
        choiceQuestion({ id: 'A1' }),
        choiceQuestion({ id: 'A1', stem: '另一题' }),
        choiceQuestion({ id: 'A1', stem: '第三题' }),
      ]),
      'mini.json',
    );
    expect(bank.questions.map((q) => q.id)).toEqual(['A1', 'A1_2', 'A1_3']);
  });

  it('改名不会覆盖其它题目显式声明的 id', () => {
    const bank = normalizeAndValidateBank(
      miniBank([
        choiceQuestion({ id: 'X' }),
        choiceQuestion({ id: 'X', stem: '另一题' }),
        choiceQuestion({ id: 'X_2', stem: '第三题' }),
      ]),
      'mini.json',
    );
    const ids = bank.questions.map((q) => q.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids).toContain('X_2');
    expect(ids).toContain('X_3');
  });
});

/* ==========================================================================
 * 选项与答案校验
 * ========================================================================== */

describe('normalizeAndValidateBank — 校验失败', () => {
  it('缺少顶层 questions 数组抛错', () => {
    expect(() => normalizeAndValidateBank({}, 'mini.json')).toThrow(/questions/);
    expect(() => normalizeAndValidateBank(null, 'mini.json')).toThrow();
  });

  it('选项不足 2 个抛错', () => {
    expect(() =>
      normalizeAndValidateBank(
        miniBank([choiceQuestion({ options: [{ id: 'A', text: '0' }] })]),
        'mini.json',
      ),
    ).toThrow(/选项不足 2 个/);
  });

  it('选项 id 重复抛错', () => {
    expect(() =>
      normalizeAndValidateBank(
        miniBank([
          choiceQuestion({
            options: [
              { id: 'A', text: '0' },
              { id: 'A', text: '1' },
            ],
          }),
        ]),
        'mini.json',
      ),
    ).toThrow(/重复选项 ID/);
  });

  it('正确答案引用了不存在的选项抛错', () => {
    expect(() =>
      normalizeAndValidateBank(
        miniBank([choiceQuestion({ correctOptionIds: ['Z'] })]),
        'mini.json',
      ),
    ).toThrow(/不存在的选项/);
  });

  it('正确答案为空抛错', () => {
    expect(() =>
      normalizeAndValidateBank(
        miniBank([choiceQuestion({ correctOptionIds: [] })]),
        'mini.json',
      ),
    ).toThrow(/正确答案为空/);
  });

  it('题干为空抛错', () => {
    expect(() =>
      normalizeAndValidateBank(
        miniBank([choiceQuestion({ stem: '   ' })]),
        'mini.json',
      ),
    ).toThrow(/题干为空/);
  });
});

/* ==========================================================================
 * 选项形态与多选推断
 * ========================================================================== */

describe('normalizeAndValidateBank — 选项形态与模式推断', () => {
  it('支持 {A: ...} 对象形态的选项', () => {
    const bank = normalizeAndValidateBank(
      miniBank([
        choiceQuestion({
          options: { A: '0', B: '1', C: '2', D: '3' },
          correctOptionIds: ['B'],
        }),
      ]),
      'mini.json',
    );
    const q = bank.questions[0];
    expect(q.kind).toBe('choice');
    if (q.kind !== 'choice') throw new Error('类型错误');
    expect(q.options.map((o) => o.id)).toEqual(['A', 'B', 'C', 'D']);
    expect(q.options[1].text).toBe('1');
  });

  it('支持字符串选项（按位置分配 A/B/C）', () => {
    const bank = normalizeAndValidateBank(
      miniBank([
        choiceQuestion({
          options: ['0', '1', '2', '3'],
          correctOptionIds: ['B'],
        }),
      ]),
      'mini.json',
    );
    const q = bank.questions[0];
    if (q.kind !== 'choice') throw new Error('类型错误');
    expect(q.options.map((o) => o.id)).toEqual(['A', 'B', 'C', 'D']);
    expect(q.options.map((o) => o.text)).toEqual(['0', '1', '2', '3']);
  });

  it('从 answer 字符串 "AB" 读取多选答案并推断 mode=multiple', () => {
    const bank = normalizeAndValidateBank(
      miniBank([
        choiceQuestion({
          answer: 'AB',
          correctOptionIds: undefined,
        }),
      ]),
      'mini.json',
    );
    const q = bank.questions[0];
    if (q.kind !== 'choice') throw new Error('类型错误');
    expect(q.correctOptionIds).toEqual(['A', 'B']);
    expect(q.mode).toBe('multiple');
  });

  it('正确选项多于一个时 mode 为 multiple', () => {
    const bank = normalizeAndValidateBank(
      miniBank([choiceQuestion({ correctOptionIds: ['A', 'C'] })]),
      'mini.json',
    );
    const q = bank.questions[0];
    if (q.kind !== 'choice') throw new Error('类型错误');
    expect(q.mode).toBe('multiple');
  });

  it('单个正确选项时 mode 为 single', () => {
    const bank = normalizeAndValidateBank(
      miniBank([choiceQuestion()]),
      'mini.json',
    );
    const q = bank.questions[0];
    if (q.kind !== 'choice') throw new Error('类型错误');
    expect(q.mode).toBe('single');
  });

  it('正确答案去重', () => {
    const bank = normalizeAndValidateBank(
      miniBank([choiceQuestion({ correctOptionIds: ['B', 'B'] })]),
      'mini.json',
    );
    const q = bank.questions[0];
    if (q.kind !== 'choice') throw new Error('类型错误');
    expect(q.correctOptionIds).toEqual(['B']);
  });
});

describe('normalizeAndValidateBank — 选择题标准解答', () => {
  it('去除首尾空白，缺失或空白时不写入 solution', () => {
    const { questions } = normalizeAndValidateBank(miniBank([
      choiceQuestion({ solution: '  两边减一。\n\n选 B。\n' }),
      choiceQuestion({ solution: ' \n ' }),
      choiceQuestion(),
    ]), 'mini.json');
    expect(questions[0]).toHaveProperty('solution', '两边减一。\n\n选 B。');
    expect(questions[1]).not.toHaveProperty('solution');
    expect(questions[2]).not.toHaveProperty('solution');
  });

  it('添加、修改标准解答或解析不影响选择题指纹', () => {
    const fingerprint = (fields: Record<string, unknown>) =>
      normalizeAndValidateBank(miniBank([choiceQuestion(fields)]), 'mini.json').questions[0].fingerprint;
    const original = fingerprint({});
    expect(original).toMatch(/^v2:[0-9a-f]{16}$/);
    expect(fingerprint({ solution: '解答一' })).toBe(original);
    expect(fingerprint({ solution: '解答二', explanation: '另一种方法' })).toBe(original);
    expect(fingerprint({ explanation: '' })).toBe(original);
  });
});

/* ==========================================================================
 * 证明题与配图
 * ========================================================================== */

describe('normalizeAndValidateBank — 证明题与配图', () => {
  it('证明题缺省 proofSteps / checkPoints 时从 solution / rubric 推导', () => {
    const bank = normalizeAndValidateBank(
      miniBank([
        {
          id: 'P001',
          kind: 'proof',
          stem: '证明某结论',
          keyIdea: '核心思路',
          solution: '第一步\n第二步',
          rubric: ['要点一'],
        },
      ]),
      'mini.json',
    );
    const q = bank.questions[0];
    if (q.kind !== 'proof') throw new Error('类型错误');
    expect(q.mode).toBe('proof');
    expect(q.originType).toBe('证明题');
    expect(q.keyIdea).toBe('核心思路');
    expect(q.proofSteps).toEqual(['第一步', '第二步']);
    expect(q.checkPoints).toEqual(['要点一']);
  });

  it('保留 images / explanationImages 并过滤非法值', () => {
    const bank = normalizeAndValidateBank(
      miniBank([
        choiceQuestion({
          images: ['./banks/images/q1.png', '', 123, null, 'data:image/png;base64,AAA'],
          explanationImages: ['./banks/images/e1.png', '   '],
        }),
      ]),
      'mini.json',
    );
    const q = bank.questions[0];
    expect(q.images).toEqual(['./banks/images/q1.png', 'data:image/png;base64,AAA']);
    expect(q.explanationImages).toEqual(['./banks/images/e1.png']);
  });

  it('没有配图字段时不写入 images', () => {
    const bank = normalizeAndValidateBank(
      miniBank([choiceQuestion()]),
      'mini.json',
    );
    expect(bank.questions[0].images).toBeUndefined();
    expect(bank.questions[0].explanationImages).toBeUndefined();
  });
});

/* ==========================================================================
 * 重名消歧
 * ========================================================================== */

describe('disambiguateDuplicateBanks', () => {
  it('重复 bankId 追加后缀并同步更新题目的 bankId', () => {
    const a = normalizeAndValidateBank(
      miniBank([choiceQuestion({ id: 'Q1' })]),
      'a.json',
      'catalog',
      'dup-id',
    );
    const b = normalizeAndValidateBank(
      miniBank([choiceQuestion({ id: 'Q2' })]),
      'b.json',
      'catalog',
      'dup-id',
    );
    const result = disambiguateDuplicateBanks([a, b]);
    expect(result[0].bankId).toBe('dup-id');
    expect(result[1].bankId).toBe('dup-id-2');
    for (const q of result[1].questions) {
      expect(q.bankId).toBe('dup-id-2');
    }
    // 原始 bankId 的题目不受影响
    for (const q of result[0].questions) {
      expect(q.bankId).toBe('dup-id');
    }
  });

  it('重复 title 追加来源标识并同步更新题目的 bankTitle', () => {
    const a = normalizeAndValidateBank(
      miniBank([choiceQuestion({ id: 'Q1' })], { title: '同名题库' }),
      '高等数学综合题库.json',
      'catalog',
      'bank-a',
    );
    const b = normalizeAndValidateBank(
      miniBank([choiceQuestion({ id: 'Q2' })], { title: '同名题库' }),
      '其他题库.json',
      'catalog',
      'bank-b',
    );
    const result = disambiguateDuplicateBanks([a, b]);
    expect(result[0].title).toBe('同名题库 [高等数学综合题库]');
    expect(result[1].title).toBe('同名题库 [其他题库]');
    expect(result[0].questions[0].bankTitle).toBe(result[0].title);
    expect(result[1].questions[0].bankTitle).toBe(result[1].title);
    expect(result[0].baseTitle).toBe('同名题库');
    expect(result[1].baseTitle).toBe('同名题库');
  });

  it('不重复的题库标题保持不变', () => {
    const a = normalizeAndValidateBank(
      miniBank([choiceQuestion()], { title: '题库甲' }),
      'a.json',
      'catalog',
      'bank-a',
    );
    const b = normalizeAndValidateBank(
      miniBank([choiceQuestion()], { title: '题库乙' }),
      'b.json',
      'catalog',
      'bank-b',
    );
    const result = disambiguateDuplicateBanks([a, b]);
    expect(result[0].title).toBe('题库甲');
    expect(result[1].title).toBe('题库乙');
  });
});

/* ==========================================================================
 * 质检
 * ========================================================================== */

describe('inspectBankQuality', () => {
  it('仅在标准解答和解析均为空时提示缺解析', () => {
    const bank = normalizeAndValidateBank(miniBank([
      choiceQuestion({ id: '标准', solution: '代入得解', explanation: '' }),
      choiceQuestion({ id: '分析' }),
      choiceQuestion({ id: '缺失', solution: ' ', explanation: '\n' }),
    ]), 'mini.json');
    const missing = inspectBankQuality(bank).warnings.filter(w => w.code === 'missing_explanation');
    expect(missing.map(w => w.questionId)).toEqual(['缺失']);
  });

  it('两层均检查跳步词，每题只提示一次，并分别检查花括号', () => {
    const bank = normalizeAndValidateBank(miniBank([
      choiceQuestion({ id: 'Q1', solution: '显然 $x^{2$' }),
      choiceQuestion({ id: 'Q2', solution: '代入得解', explanation: '易得答案' }),
      choiceQuestion({ id: 'Q3', solution: '显然 ${x$', explanation: '显然 $x}$' }),
    ]), 'mini.json');
    const { warnings } = inspectBankQuality(bank);
    const jumps = warnings.filter(w => w.code === 'forbidden_jump_word');
    expect(jumps.map(w => w.questionId)).toEqual(['Q1', 'Q2', 'Q3']);
    expect(jumps[0].message).toContain('标准解答中出现跳步词「显然」');
    expect(jumps[1].message).toContain('解析中出现跳步词「易得」');
    expect(warnings.filter(w => w.code === 'unbalanced_braces').map(w => w.message)).toEqual([
      '题目 Q1 标准解答 LaTeX 花括号不平衡（左 1 / 右 0）',
      '题目 Q3 标准解答 LaTeX 花括号不平衡（左 1 / 右 0）',
      '题目 Q3 解析 LaTeX 花括号不平衡（左 0 / 右 1）',
    ]);
  });

  it('报告题数 / 分类数 / issues 数正确', () => {
    const bank = normalizeAndValidateBank(
      miniBank(
        [
          choiceQuestion({ id: 'Q1' }),
          choiceQuestion({ id: 'Q2', stem: '另一题' }),
          { id: 'P1', kind: 'proof', stem: '证明题', keyIdea: '思路' },
        ],
        { issues: ['一个历史问题'] },
      ),
      'mini.json',
    );
    const report = inspectBankQuality(bank);
    expect(report.totalQuestions).toBe(3);
    expect(report.choiceCount).toBe(2);
    expect(report.proofCount).toBe(1);
    expect(report.issuesCount).toBe(1);
    expect(report.bankId).toBe(bank.bankId);
    expect(report.title).toBe(bank.title);
  });

  it('坏题库能报出 missing_tags / forbidden_jump_word / unbalanced_braces / duplicate_stem', () => {
    const badBank: Bank = {
      bankId: 'bad',
      bankVersion: '1.0.0',
      subject: '测试',
      title: '坏题库',
      baseTitle: '坏题库',
      description: '',
      fileName: 'bad.json',
      source: 'catalog',
      issues: [],
      questions: [
        {
          id: 'Q1',
          bankId: 'bad',
          bankTitle: '坏题库',
          orderIndex: 0,
          kind: 'choice',
          mode: 'single',
          originType: '选择题',
          category: '默认章节',
          tags: [],
          sourceRef: '',
          stem: '重复题干 $\\frac{1}{2',
          options: [
            { id: 'A', text: '0' },
            { id: 'B', text: '1' },
          ],
          correctOptionIds: ['A'],
          explanation: '显然成立。',
        },
        {
          id: 'Q2',
          bankId: 'bad',
          bankTitle: '坏题库',
          orderIndex: 1,
          kind: 'choice',
          mode: 'single',
          originType: '选择题',
          category: '默认章节',
          tags: [],
          sourceRef: '',
          stem: '重复题干 $\\frac{1}{2',
          options: [
            { id: 'A', text: '0' },
            { id: 'B', text: '1' },
          ],
          correctOptionIds: ['A'],
          explanation: '',
        },
      ],
    };

    const report = inspectBankQuality(badBank);
    const codes = report.warnings.map((w) => w.code);
    expect(codes).toContain('missing_tags');
    expect(codes).toContain('forbidden_jump_word');
    expect(codes).toContain('unbalanced_braces');
    expect(codes).toContain('duplicate_stem');
    expect(codes).toContain('missing_explanation');

    const jump = report.warnings.find((w) => w.code === 'forbidden_jump_word');
    expect(jump?.message).toContain('显然');
    expect(jump?.questionId).toBe('Q1');

    // 两道重复题干各产生一条 duplicate_stem
    expect(report.warnings.filter((w) => w.code === 'duplicate_stem')).toHaveLength(2);
  });

  it('FORBIDDEN_JUMP_WORDS 至少包含 显然 与 易得', () => {
    expect(FORBIDDEN_JUMP_WORDS).toContain('显然');
    expect(FORBIDDEN_JUMP_WORDS).toContain('易得');
  });

  it('真实样本题库质检无花括号不平衡告警', () => {
    const bank = normalizeAndValidateBank(
      SAMPLE_RAW,
      'banks/高等数学综合题库.json',
      'catalog',
    );
    const report = inspectBankQuality(bank);
    expect(report.warnings.filter((w) => w.code === 'unbalanced_braces')).toHaveLength(0);
    expect(report.totalQuestions).toBe(342);
  });
});
