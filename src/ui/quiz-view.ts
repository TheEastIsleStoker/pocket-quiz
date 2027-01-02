import { judgeChoiceQuestion } from '../domain/judge';
import { getMasteryStatus } from '../domain/spaced-repetition';
import type { SessionItem } from '../types';
import type { AppState } from './state';
import { button, chip, clock, el, muted, progress, row, toggle } from './dom';
import { confirmDialog } from './modals';
import { choices, explanation, noteEditor, stem } from './question';
import { deadlineOf, keyOf, remaining } from './round';
import { Scratchpad } from './scratchpad';

let pad: Scratchpad | undefined;
const labels = { right: '回答正确', wrong: '回答错误', dont_know: '不会做 / 未作答', verifying: '请核对证明', unanswered: '未作答' };
const responded = (it: SessionItem) => it.selectedOrigIds.length > 0 || it.proofFirstPick === 'know';

export function quizView(app: AppState, root: HTMLElement, signal: AbortSignal) {
  const s = app.session!;
  if (pad && pad.sessionId !== s.id) { pad.dispose(); pad = undefined; }
  const index = s.currentIndex;
  const item = s.items[index];
  const q = item.question;
  const key = keyOf(q);
  const exam = s.mode === 'exam';
  const review = s.finished;
  const testing = exam && s.submittedAt === undefined;
  const selfCheck = !review && item.status === 'verifying';
  const canPick = !review && !selfCheck && (testing || !item.countedInStats);
  const reveal = review || selfCheck || item.countedInStats;
  const counted = s.items.filter(it => it.countedInStats).length;
  const done = testing || review ? s.items.filter(responded).length : counted;
  const last = index === s.items.length - 1;
  const timer = el('strong', 'timer');
  let submitting = false;

  function expire() {
    if (submitting || !testing) return;
    submitting = true;
    document.querySelectorAll('dialog[open]').forEach(node => (node as HTMLDialogElement).close());
    void app.submitExam();
  }
  function expiredGuard() {
    if (testing && Date.now() >= deadlineOf(s)) { expire(); return true; }
    return false;
  }
  function tick() {
    const seconds = remaining(s);
    timer.textContent = clock(seconds);
    timer.classList.toggle('urgent', seconds < 300);
    if (!seconds && !signal.aborted) expire();
  }
  if (testing) {
    tick();
    if (signal.aborted) return;
    const interval = window.setInterval(tick, 500);
    signal.addEventListener('abort', () => clearInterval(interval));
    document.addEventListener('visibilitychange', tick, { signal });
    window.addEventListener('pagehide', () => { void app.saveSession(); }, { signal });
  }
  signal.addEventListener('abort', () => {
    if (pad?.sessionId === s.id && app.view !== 'quiz' && app.view !== 'review') {
      pad.dispose();
      pad = undefined;
    }
  }, { once: true });

  function repaint() {
    void app.saveSession();
    app.refresh();
  }
  function move(to: number) {
    if (selfCheck || to < 0 || to >= s.items.length) return;
    app.goTo(to);
  }
  async function finish() {
    if (review) return app.go('summary');
    if (selfCheck) return;
    if (expiredGuard()) return;
    const unfinished = testing ? s.items.length - done : s.items.length - counted;
    if (testing || unfinished > 0) {
      const title = testing ? '确认交卷评分？' : '提前结算本轮？';
      const detail = `还有 ${unfinished} 题未作答。` + (testing ? '未作答记为不会做，交卷后不可改答。' : '仅统计已作答题目。');
      if (!await confirmDialog(title, detail) || signal.aborted) return;
      if (expiredGuard()) return;
    }
    if (testing) await app.submitExam();
    else await app.finish();
  }
  function afterAnswer() {
    app.refresh();
    if (app.session !== s || item.status !== 'right' || !app.prefs.autoNext) return;
    const card = root.firstElementChild;
    window.setTimeout(() => {
      if (app.session !== s || !card?.isConnected || document.querySelector('dialog[open]')
        || document.activeElement?.matches('textarea,input')) return;
      const current = s.currentIndex;
      if (s.items[current] !== item || current >= s.items.length - 1) return;
      app.goTo(current + 1);
    }, 550);
  }
  function submitChoices() {
    if (!canPick || testing || q.kind !== 'choice' || !item.selectedOrigIds.length) return;
    app.answer(item, judgeChoiceQuestion(q, item.selectedOrigIds).outcome);
    afterAnswer();
  }
  function pick(id: string) {
    if (!canPick || q.kind !== 'choice') return;
    if (expiredGuard()) return;
    const selected = item.selectedOrigIds;
    if (selected.includes(id)) item.selectedOrigIds = selected.filter(x => x !== id);
    else item.selectedOrigIds = q.mode === 'multiple' ? [...selected, id] : [id];
    if (!testing && q.mode === 'single') submitChoices();
    else repaint();
  }
  function skip() {
    if (!canPick) return;
    if (expiredGuard()) return;
    item.selectedOrigIds = [];
    if (q.kind === 'proof') item.proofFirstPick = 'dont_know';
    if (testing) return repaint();
    app.answer(item, 'dont_know');
    afterAnswer();
  }
  function flag() {
    if (review || selfCheck) return;
    item.flagged = !item.flagged;
    repaint();
  }
  function favorite() {
    app.toggleFavorite(q);
    repaint();
  }
  function master() {
    app.toggleMastered(q);
    repaint();
  }
  function bookmark() {
    if (app.stats[key]?.inWrongBook) app.removeWrong([key]);
    else app.addWrong(q);
    repaint();
  }
  const finishLabel = review ? '返回报告' : testing ? '交卷评分' : counted < s.items.length ? '提前结算本轮' : '查看报告';
  const tools = row();
  const card = el('article', 'panel question stack');
  if (!pad || pad.sessionId !== s.id) pad = new Scratchpad(s.id);
  const padSlot = el('div', 'pad-slot');
  tools.append(pad.mount(key, padSlot));
  if (!review && !selfCheck) tools.append(button(item.flagged ? '🚩 取消标记' : '🚩 标记不确定', flag, item.flagged ? 'flagged' : ''));
  if (!selfCheck) tools.append(button(finishLabel, () => { void finish(); }, testing ? 'primary' : ''));
  const title = review ? `${s.title} · 答案回顾` : exam && selfCheck ? '交卷后 · 证明自评' : s.title;
  root.append(el('div', 'between quiz-heading', row(el('h1', '', title), ...(testing ? [timer] : [])), tools));
  const rec = app.stats[key];
  const actions = row();
  if (!selfCheck) {
    const star = chip(rec?.isFavorite ? '★ 已收藏' : '☆ 收藏', !!rec?.isFavorite, favorite);
    star.classList.add('favorite');
    actions.append(star);
    if (!testing) {
      const mastered = getMasteryStatus(rec, Date.now()) === 'mastered';
      const mastery = chip(mastered ? '✓ 已掌握（取消）' : '✓ 标为已掌握', mastered, master);
      mastery.classList.add('mastered');
      actions.append(mastery);
    }
    actions.append(button(rec?.inWrongBook ? '移出错题本' : '加入错题本', bookmark, 'link'));
  }
  card.append(el('div', 'between', muted(`${q.bankTitle} · ${q.id} ${q.sourceRef}`), actions),
    stem(q, index + 1), padSlot);
  if (q.kind === 'choice') card.append(choices(q, item.displayOptions, item.selectedOrigIds, reveal, pick));
  else if (canPick) {
    card.append(muted(testing ? '请在纸上或草稿板作答，交卷后对照采分点自评。' : '请先独立证明，再对照标准过程核对。'),
      row(button(testing ? '已作答' : '会做 · 核对证明', () => {
        if (expiredGuard()) return;
        item.proofFirstPick = 'know';
        if (!testing) item.status = 'verifying';
        repaint();
      }, item.proofFirstPick === 'know' ? 'primary' : ''),
      button(testing ? '跳过' : '不会做', skip, item.proofFirstPick === 'dont_know' ? 'flagged' : '')));
  }
  if (reveal) {
    const feedback = el('strong', `result ${item.status}`, labels[item.status]);
    if (item.autoAddedThisTurn) feedback.append(' · 已自动加入错题本');
    if (item.graduatedThisTurn) feedback.append(' · 已毕业');
    card.append(feedback, explanation(q, item.displayOptions));
    if (selfCheck) {
      const judge = (correct: boolean) => {
        app.verifyProof(item, correct);
        if (!exam) afterAnswer();
      };
      card.append(row(button('有疏漏', () => judge(false)), button('核对无误', () => judge(true), 'primary')));
    }
  }
  if (!selfCheck) {
    const actions = row();
    if (!testing && canPick && q.kind === 'choice') {
      actions.append(button('不会做（看答案）', skip));
      if (q.mode === 'multiple') actions.append(button('确认提交', submitChoices, 'primary', !item.selectedOrigIds.length));
    }
    card.append(el('div', 'between divider', button('← 上一题', () => move(index - 1), '', !index), actions,
      last ? button(finishLabel, () => { void finish(); }, 'primary') : button('下一题 →', () => move(index + 1), 'primary')));
  }
  if (reveal && !selfCheck) card.append(noteEditor(app, q));
  const aside = el('aside', 'panel stack sheet', el('div', 'between', el('h2', '', '答题卡'),
    muted(`第 ${index + 1} / ${s.items.length} 题`)), progress(done / s.items.length));
  if (!selfCheck) {
    const grid = el('div', 'sheet-grid');
    s.items.forEach((it, i) => {
      const isResponded = responded(it);
      const status = testing ? (isResponded ? 'picked' : '')
        : review ? (isResponded ? it.status : 'unanswered') : it.status;
      const cell = button(String(i + 1), () => move(i), status);
      if (i === index) cell.setAttribute('aria-current', 'step');
      if (it.flagged) cell.classList.add('marked');
      const detail = testing ? (isResponded ? '已答' : '未答')
        : review ? (isResponded ? labels[it.status] : labels.unanswered) : labels[it.status];
      cell.title = `${it.flagged ? '已标记 · ' : ''}${detail}`;
      grid.append(cell);
    });
    aside.append(muted(`已答 ${done} 题 · 标记 ${s.flaggedKeys.length} 题`), grid);
    if (!testing && !review) aside.append(toggle('答对自动下一题', app.prefs.autoNext, v => {
      app.prefs.autoNext = v;
      void app.savePrefs();
      repaint();
    }));
    aside.append(muted(`A–H / 1–8 选择 · H 不会做 · S 错题本 · V 收藏${testing ? '' : ' · M 已掌握'} · F 标记 · ← → 翻题 · Enter 提交多选或下一题。字母与选项冲突时用 Shift + H / F 执行操作。`));
  } else aside.append(muted('请逐项核对证明过程后再继续。'));
  root.append(el('div', 'layout quiz-layout', card, aside));
  if (selfCheck) return;
  document.addEventListener('keydown', e => {
    if (e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.isComposing || document.querySelector('dialog[open]') ||
      document.activeElement?.matches('input,textarea,select,[contenteditable]')) return;
    if (e.key === 'Enter' && document.activeElement?.matches('button:focus-visible')) return;
    const k = e.key.toUpperCase();
    const opt = /^[1-8]$/.test(k) ? item.displayOptions[Number(k) - 1] : item.displayOptions.find(o => o.displayKey === k);
    if (opt && canPick && !(e.shiftKey && (k === 'H' || k === 'F'))) pick(opt.origId);
    else if (k === 'H') skip();
    else if (k === 'S') bookmark();
    else if (k === 'V') favorite();
    else if (k === 'M' && !testing) master();
    else if (k === 'F') flag();
    else if (e.key === 'ArrowLeft') move(index - 1);
    else if (e.key === 'Enter' && canPick && !testing && q.mode === 'multiple') submitChoices();
    else if (e.key === 'Enter' && last) void finish();
    else if (e.key === 'ArrowRight' || e.key === 'Enter') move(index + 1);
    else return;
    e.preventDefault();
  }, { signal });
}
