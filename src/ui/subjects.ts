import { ALL_SUBJECTS, type AppState } from './state';
import { button, el, muted, row } from './dom';
import { dataModal } from './modals';

export function subjectChoices(app: AppState) {
  const subjects = app.subjects;
  const choices = subjects.map(({ name, reserved }) => ({
    name, reserved, label: `${name === '大学化学' ? '🧪' : '📘'} ${name}`,
  }));
  if (subjects.filter(s => !s.reserved).length >= 2) {
    choices.push({ name: ALL_SUBJECTS, reserved: false, label: '🌐 全部学科' });
  }
  return choices;
}

export function switchSubject(app: AppState, name: string) {
  app.setSubject(name);
  void app.savePrefs();
  app.refresh();
}

export function emptySubject(app: AppState) {
  const chemistry = app.currentSubject === '大学化学';
  const first = app.subjects.find(s => !s.reserved);
  const actions = row(button(chemistry ? '+ 导入大学化学题库' : '+ 导入题库', () => dataModal(app), 'primary'));
  if (first) actions.append(button(`${app.view === 'home' ? '返回' : '切换到'}${first.name}`, () => switchSubject(app, first.name)));
  const heading = row(el('h2', '', chemistry ? '🧪 大学化学' : '尚无题库'));
  if (chemistry) heading.append(el('span', 'pill', '已预留学科'));
  return el('section', 'panel setup stack empty-subject', heading,
    muted(chemistry ? '这里是独立的化学工作区，支持离线渲染 \\ce{...} 化学方程式。将学科为「大学化学」的 JSON 题库放入 banks/大学化学/ 并重新构建，或直接导入 JSON 即可开始练习。'
      : '导入 JSON 题库后即可开始学习。'), actions);
}
