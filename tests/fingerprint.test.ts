import { describe, expect, it } from 'vitest';
import { normalizeAndValidateBank } from '../src/domain/bank-normalizer';
import {
  computeFingerprint, fnv1a64, migrateStatsByFingerprint, normalizeForFingerprint, reconcileBankStats,
} from '../src/domain/fingerprint';
import { createQuestionRecord, makeQuestionKey } from '../src/types';
import type { Bank, StatsMap } from '../src/types';

const bankId = '数学::一';
const key = (id: string) => makeQuestionKey(bankId, id);
const choice = { kind: 'choice', stem: '求值', options: { A: '0', B: '1' }, correctOptionIds: ['B'] };

function bank(...stems: string[]): Bank {
  return normalizeAndValidateBank({ bankId, questions: stems.map(stem => ({ ...choice, stem })) }, '题库.json');
}

function history(previous: Bank): StatsMap {
  const stats: StatsMap = {};
  for (const q of previous.questions) {
    stats[key(q.id)] = createQuestionRecord({
      attempts: q.orderIndex + 4, rightCount: 2, wrongStreak: 2, totalWrong: 2,
      nextReviewAt: 1780000000000, inWrongBook: true, wrongReason: 'auto',
      note: `${q.stem} 的笔记 ${q.id}`, fingerprint: q.fingerprint,
    });
  }
  return stats;
}

describe('题目指纹', () => {
  it('只合并连续空白、去首尾空白、统一指定中文标点', () => {
    expect(normalizeForFingerprint('  Hello\n\t World！　')).toBe('Hello World!');
    expect(normalizeForFingerprint('，。；：！？（）【】“”‘’、…—《》')).toBe(`,.;:!?()[]""''、…—《》`);
    expect(bank(' 若   x， 则 y。').questions[0].fingerprint).toBe(bank('若 x, 则 y.').questions[0].fingerprint);
  });

  it.each([
    ['1.2', '12'], ['x!', 'x'], ['x', 'X'], ['1 2', '12'], ['x+1', 'x-1'],
    ['(x)', 'x'], ['[x]', 'x'], ['{x}', 'x'], ['x^2', 'x2'], ['x_1', 'x1'],
    ['a*b', 'ab'], ['a/b', 'ab'], ['a=b', 'ab'], ['x,y', 'xy'],
  ])('区分 %s 和 %s', (a, b) => {
    const [left, right] = bank(a, b).questions;
    expect(left.fingerprint).not.toBe(right.fingerprint);
  });

  it('选择题区分模式、选项 ID 与文本映射、正确答案、题干和解析配图；忽略旧指纹', () => {
    const variants = [
      {}, { mode: 'multiple' }, { options: { A: '1', B: '0' } }, { options: { C: '0', B: '1' } },
      { options: { A: '0!', B: '1' } }, { correctOptionIds: ['A'] }, { images: ['a.png'] },
      { images: ['b.png'] }, { explanationImages: ['a.png'] },
    ];
    const questions = variants.map(v => ({ ...choice, ...v, fingerprint: 'stale' }));
    const normalized = normalizeAndValidateBank({ questions }, 'a.json');
    expect(new Set(normalized.questions.map(q => q.fingerprint)).size).toBe(variants.length);
  });

  it('保留选项和答案的原始数组，显示顺序不改变身份', () => {
    const questions = [
      { ...choice, correctOptionIds: ['B', 'A'] },
      { ...choice, options: { B: '1', A: '0' }, correctOptionIds: ['A', 'B'] },
    ];
    const [a, b] = normalizeAndValidateBank({ questions }, 'a.json').questions;
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a).toMatchObject({ correctOptionIds: ['B', 'A'] });
    expect(b).toMatchObject({ options: [{ id: 'B' }, { id: 'A' }] });
  });

  it('证明题区分题型、思路、步骤内容与顺序以及配图', () => {
    const proof = { kind: 'proof', stem: choice.stem, keyIdea: '归纳', proofSteps: ['甲', '乙'] };
    const questions = [choice, proof, { ...proof, keyIdea: '反证' }, { ...proof, proofSteps: ['乙', '甲'] },
      { ...proof, proofSteps: ['甲乙'] }, { ...proof, images: ['a.png'] }];
    const normalized = normalizeAndValidateBank({ questions }, 'proof.json');
    expect(new Set(normalized.questions.map(q => q.fingerprint)).size).toBe(questions.length);
  });
});

describe('题号漂移的两阶段迁移', () => {
  it.each([
    { label: '交换', before: ['甲', '乙'], after: ['乙', '甲'] },
    { label: '头部插题', before: ['甲', '乙', '丙'], after: ['新', '甲', '乙', '丙'] },
    { label: '三题循环', before: ['甲', '乙', '丙'], after: ['丙', '甲', '乙'] },
  ])('$label：一次完成迁移，保留历史且幂等，不重复错题', ({ before, after }) => {
    const old = bank(...before);
    const stats = history(old);
    const current = bank(...after);
    const expected: StatsMap = {};
    for (const q of old.questions) {
      const target = current.questions.find(next => next.stem === q.stem)!;
      expected[key(target.id)] = stats[key(q.id)];
    }
    const result = migrateStatsByFingerprint([current], stats);
    expect(result.report).toEqual({ preserved: 0, migrated: before.length, orphaned: 0, ambiguous: 0, conflicts: 0 });
    expect(result.stats).toEqual(expected);
    expect(result.stats).not.toBe(stats);
    expect(stats).toEqual(history(old));
    const repeat = migrateStatsByFingerprint([current], result.stats);
    expect(repeat.stats).toEqual(expected);
    expect(repeat.report).toMatchObject({ migrated: 0, preserved: before.length });
  });

  it('同题号匹配优先；剩余同指纹题目可一对一认领', () => {
    const stats = history(bank('甲', '甲'));
    const current = bank('甲', '新', '甲');
    const result = migrateStatsByFingerprint([current], stats);
    expect(result.stats).toEqual({ [key('Q001')]: stats[key('Q001')], [key('Q003')]: stats[key('Q002')] });
    expect(result.report).toMatchObject({ preserved: 1, migrated: 1 });
  });

  it('原位无指纹也保留，另一条历史不能覆盖它', () => {
    const stats = history(bank('旧', '甲'));
    delete stats[key('Q001')].fingerprint;
    const result = migrateStatsByFingerprint([bank('甲')], stats);
    expect(result.stats).toEqual(stats);
    expect(result.report).toMatchObject({ preserved: 1, migrated: 0, conflicts: 1 });
  });

  it.each([
    { before: ['甲'], after: ['新', '甲', '甲'] },
    { before: ['甲', '甲'], after: ['新', '另', '甲'] },
    { before: ['甲', '甲'], after: ['新', '另', '甲', '甲'] },
  ])('源或目标不唯一时保留原记录：$before -> $after', ({ before, after }) => {
    const stats = history(bank(...before));
    const result = migrateStatsByFingerprint([bank(...after)], stats);
    expect(result.stats).toEqual(stats);
    expect(result.report).toMatchObject({ ambiguous: before.length, migrated: 0 });
  });

  it('末端孤立记录阻塞整条链，不影响独立交换', () => {
    const stats = history(bank('甲', '乙', '删除', '丙', '丁'));
    const current = bank('新', '甲', '乙', '丁', '丙');
    const result = migrateStatsByFingerprint([current], stats);
    expect(result.stats).toEqual({ ...stats, [key('Q004')]: stats[key('Q005')], [key('Q005')]: stats[key('Q004')] });
    expect(result.report).toEqual({ preserved: 0, migrated: 2, orphaned: 1, ambiguous: 0, conflicts: 2 });
    expect(migrateStatsByFingerprint([current], result.stats).stats).toEqual(result.stats);
  });

  it('不依赖题目自带指纹，不跨题库，保留缺失题号的无指纹历史', () => {
    const old = bank('甲', '乙');
    const stats = history(old);
    const other = makeQuestionKey('其他题库', 'Q001');
    stats[other] = createQuestionRecord({ fingerprint: old.questions[0].fingerprint });
    stats[key('已删')] = createQuestionRecord({ note: '无指纹' });
    const current = bank('乙', '甲');
    current.questions.forEach((q, i) => { q.fingerprint = old.questions[i].fingerprint; });
    const result = migrateStatsByFingerprint([current], stats);
    expect(result.stats).toEqual({ ...stats, [key('Q001')]: stats[key('Q002')], [key('Q002')]: stats[key('Q001')] });
    expect(result.report).toMatchObject({ migrated: 2, orphaned: 1 });
  });
});

describe('加载题库时隔离历史', () => {
  it('原题号被新题占用时另存旧记录，不覆盖已有存档；旧题恢复时仍可认领', () => {
    const stats = history(bank('1.2'));
    const existing = key('~orphan:Q001');
    stats[existing] = createQuestionRecord({ note: '已有存档' });
    const current = bank('12');
    const result = reconcileBankStats(current, stats);
    expect(result.changed).toBe(true);
    expect(result.stats[key('Q001')]).toBeUndefined();
    expect(result.stats[existing]).toEqual(stats[existing]);
    expect(Object.values(result.stats)).toContainEqual(stats[key('Q001')]);
    expect(reconcileBankStats(current, result.stats).changed).toBe(false);
    result.stats[key('Q001')] = createQuestionRecord({ fingerprint: current.questions[0].fingerprint, attempts: 1 });
    const recovered = reconcileBankStats(bank('12', '1.2'), result.stats);
    expect(recovered.stats).toEqual({ [existing]: stats[existing], [key('Q001')]: result.stats[key('Q001')], [key('Q002')]: stats[key('Q001')] });
  });

  it('先隔离阻塞链末端，再一次性迁移上游记录', () => {
    const stats = history(bank('甲', '乙', '旧'));
    const current = bank('新', '甲', '乙');
    const result = reconcileBankStats(current, stats);
    expect(result.stats[key('Q001')]).toBeUndefined();
    expect(result.stats[key('Q002')]).toEqual(stats[key('Q001')]);
    expect(result.stats[key('Q003')]).toEqual(stats[key('Q002')]);
    expect(Object.values(result.stats)).toContainEqual(stats[key('Q003')]);
    expect(reconcileBankStats(current, result.stats).changed).toBe(false);
  });

  it('只升级同题号兼容的旧指纹与无指纹记录，不用旧算法跨题号猜测', () => {
    const current = bank('X!', '乙', '丙');
    const stats: StatsMap = {
      [key('Q001')]: createQuestionRecord({ fingerprint: fnv1a64('x\u00010\u00011'), attempts: 3 }),
      [key('Q002')]: createQuestionRecord({ note: '旧笔记' }),
      [key('旧')]: createQuestionRecord({ fingerprint: fnv1a64('丙\u00010\u00011') }),
    };
    const result = reconcileBankStats(current, stats);
    expect(result.stats[key('Q001')]).toEqual({ ...stats[key('Q001')], fingerprint: computeFingerprint(current.questions[0]) });
    expect(result.stats[key('Q002')]).toEqual({ ...stats[key('Q002')], fingerprint: computeFingerprint(current.questions[1]) });
    expect(result.stats[key('Q003')]).toBeUndefined();
    expect(result.stats[key('旧')]).toEqual(stats[key('旧')]);
    expect(result.report).toMatchObject({ preserved: 2, orphaned: 1, migrated: 0 });
    expect(reconcileBankStats(current, result.stats).changed).toBe(false);
  });
});
