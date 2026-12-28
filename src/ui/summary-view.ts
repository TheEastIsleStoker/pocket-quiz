import { gradeExamPaper } from '../domain/judge';
import type { DiagnosticBucket, SessionItem } from '../types';
import type { AppState } from './state';
import { button, clock, el, muted, percent, progress, row } from './dom';

function breakdown(label: string, groups: DiagnosticBucket[]) {
  const node = el('section', 'panel stack', el('h2', '', `${label}诊断`));
  if (!groups.length) {
    node.append(muted(`没有可统计的${label}。`));
    return node;
  }
  const body = el('tbody');
  for (const g of groups) body.append(el('tr', '', el('td', '', g.name), el('td', '', String(g.total)),
    el('td', '', `${g.correct} / ${g.wrong}`), el('td', '', g.correct + g.wrong ? percent(g.accuracy) : '—', progress(g.accuracy))));
  node.append(el('div', 'table-scroll', el('table', '', el('thead', '', el('tr', '',
    ...[label, '题数', '对 / 错', '正确率'].map(text => el('th', '', text)))), body)));
  return node;
}

export function summaryView(app: AppState, root: HTMLElement) {
  const s = app.session!;
  const exam = s.mode === 'exam';
  const responded = (it: SessionItem) => it.selectedOrigIds.length > 0 || it.proofFirstPick === 'know';
  const graded = s.items.filter(it => it.countedInStats);
  const report = gradeExamPaper(graded, Math.floor((s.updatedAt - s.createdAt) / 1000));
  const unattempted = s.items.filter(it => exam ? !responded(it) : it.status === 'unanswered');
  const incorrect = s.items.filter(it => !unattempted.includes(it)
    && (it.status === 'wrong' || it.status === 'dont_know'));
  const retry = incorrect;
  const review = (index: number) => { s.currentIndex = index; app.go('review'); };
  const changes = (label: string, items: SessionItem[]) => {
    const section = el('section', 'panel stack', el('h2', '', `${label} · ${items.length} 题`));
    for (const it of items) {
      const i = s.items.indexOf(it);
      section.append(button(`${i + 1}. ${it.question.stem.slice(0, 80)}`, () => review(i), 'link excerpt'));
    }
    return section;
  };
  const metrics = el('div', 'metrics');
  for (const [label, text] of [['得分', `${report.score} / 100`], ['正确率', percent(report.accuracy)],
    ['答对', `${report.correct} / ${report.total}`], ['用时', clock(report.durationSeconds)]]) {
    metrics.append(el('div', '', muted(label), el('strong', '', text)));
  }
  const actions = row(button('回顾全部答案', () => review(0), 'primary'),
    button(`重练未掌握（${retry.length}）`, () => app.drill(retry.map(it => it.question), '重练未掌握'), '', !retry.length),
    button('再来一轮', () => app.repeat(s)), button('前往错题本', () => app.go('wrongbook')), button('返回主页', () => app.go('home')));
  if (incorrect.length) actions.append(button('查看错题', () => review(s.items.indexOf(incorrect[0])), 'link'));
  root.append(el('h1', '', `${s.title} · ${s.mode === 'exam' ? '考试报告' : '本轮报告'}`),
    el('section', 'panel stack', metrics, muted(`本轮共 ${s.items.length} 题，计分 ${graded.length} 题，未作答 ${unattempted.length} 题。诊断正确率按判对与判错的题目计算，未选答案不计入分母。`), actions),
    el('div', 'columns', changes('新自动入本', graded.filter(it => it.autoAddedThisTurn)),
      changes('新毕业', graded.filter(it => it.graduatedThisTurn))),
    el('div', 'columns', breakdown('章节', report.byCategory), breakdown('考点', report.byTag)));
}
