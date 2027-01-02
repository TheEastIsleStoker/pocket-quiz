import type { DisplayOption, Question } from '../types';
import { renderChoiceExplanation, renderImageGallery, renderRichText } from '../renderer/math-engine';
import type { AppState } from './state';
import { button, el, muted, row } from './dom';
import { displayOptions, keyOf } from './round';
import { lightbox } from './modals';
import { toast } from './toast';

export function rich(text: string, className = '') {
  const node = el('div', className);
  renderRichText(node, text);
  return node;
}

function gallery(images: string[]) {
  const node = el('div', 'gallery');
  renderImageGallery(node, images, lightbox);
  return node;
}

export function stem(q: Question, number: number) {
  const type = q.mode === 'proof' ? '证明' : q.mode === 'single' ? '单选' : '多选';
  const meta = row(el('span', 'pill', `${number} · ${type}`), muted(`${q.category} · ${q.originType}`),
    ...q.tags.map(t => el('span', 'tag', t)));
  const node = el('div', 'statement', meta, rich(q.stem, 'stem'));
  if (q.images) node.append(gallery(q.images));
  return node;
}

export function matchesKeyword(q: Question, keyword: string, note = '') {
  if (!keyword) return true;
  const fields = [q.id, q.stem, q.category, q.sourceRef, ...q.tags, note];
  if (q.kind === 'choice') fields.push(q.solution ?? '', q.explanation, ...q.options.map(o => o.text));
  else fields.push(q.keyIdea, ...q.proofSteps, ...q.checkPoints);
  return fields.some(text => text.toLowerCase().includes(keyword));
}

export function choices(q: Question, options: DisplayOption[], picks: string[], reveal: boolean, pick?: (id: string) => void) {
  const list = el('div', 'choices');
  if (q.kind !== 'choice') return list;
  for (const { displayKey, origId, text } of options) {
    const selected = picks.includes(origId);
    const node = pick && !reveal ? button('', () => pick(origId)) : el('div');
    node.className = 'choice';
    node.classList.toggle('picked', selected);
    if (pick) node.setAttribute('aria-pressed', String(selected));
    node.append(el('strong', 'letter', displayKey), rich(text));
    if (reveal) {
      const correct = q.correctOptionIds.includes(origId);
      if (correct || selected) node.classList.add(correct ? 'right' : 'wrong');
      if (selected) node.append(el('small', '', '已选'));
    }
    list.append(node);
  }
  return list;
}

export function explanation(q: Question, options = displayOptions(q)) {
  const panel = el('div', 'explanation');
  if (q.kind === 'choice') {
    const answer = options.filter(o => q.correctOptionIds.includes(o.origId)).map(o => o.displayKey);
    const body = el('div', 'solution');
    renderChoiceExplanation(body, { solution: q.solution, explanation: q.explanation });
    panel.append(el('strong', 'answer', `正确答案：${answer.join('、')}`), body);
  } else {
    if (q.keyIdea) panel.append(el('h3', '', '关键思路'), rich(q.keyIdea));
    panel.append(el('h3', '', '证明过程'), ...q.proofSteps.map(step => rich(step)));
    if (q.checkPoints.length) panel.append(el('h3', '', '采分核对点'), ...q.checkPoints.map(point => rich(`· ${point}`)));
  }
  if (q.explanationImages) panel.append(gallery(q.explanationImages));
  return panel;
}

const noteDrafts = new WeakMap<AppState, Map<string, { q: Question; text: string }>>();

export function flushNoteDrafts(app: AppState) {
  const drafts = noteDrafts.get(app);
  if (!drafts) return;
  for (const [key, { q, text }] of drafts) {
    if (text !== (app.stats[key]?.note ?? '')) app.note(q, text);
    drafts.delete(key);
  }
}

export function noteEditor(app: AppState, q: Question, onEdit?: () => void) {
  const text = el('textarea');
  text.rows = 3;
  text.placeholder = '记录思路或易错点，支持 $公式$';
  text.setAttribute('aria-label', '个人笔记');
  const key = keyOf(q);
  text.value = noteDrafts.get(app)?.get(key)?.text ?? app.stats[key]?.note ?? '';
  const preview = el('div', 'preview');
  preview.hidden = true;
  text.onblur = () => flushNoteDrafts(app);
  text.oninput = () => {
    let drafts = noteDrafts.get(app);
    if (!drafts) noteDrafts.set(app, drafts = new Map());
    if (text.value === (app.stats[key]?.note ?? '')) drafts.delete(key);
    else drafts.set(key, { q, text: text.value });
    onEdit?.();
    if (!preview.hidden) renderRichText(preview, text.value);
  };
  const show = button('公式预览', () => {
    preview.hidden = !preview.hidden;
    show.textContent = preview.hidden ? '公式预览' : '收起预览';
    if (!preview.hidden) renderRichText(preview, text.value);
  }, 'link');
  return el('div', 'notes', el('div', 'between', el('h3', '', '个人笔记'),
    row(show, button('保存笔记', () => { flushNoteDrafts(app); toast('笔记已保存'); }, 'link'))), text, preview);
}
