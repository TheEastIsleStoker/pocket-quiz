import { judgeChoiceQuestion } from '../domain/judge';
import { parseQuestionKey } from '../types';
import type { PrintTemplate, Question } from '../types';
import type { AppState } from './state';
import { emptySubject } from './subjects';
import { isOrphanKey } from './state';
import { button, chip, el, muted, pager, row, search, select, toggle } from './dom';
import { choices, explanation, flushNoteDrafts, matchesKeyword, noteEditor, rich, stem } from './question';
import { toast } from './toast';
import { displayOptions, keyOf } from './round';
import { confirmDialog, printModal } from './modals';

const pageSize = 25;

interface SelfTest {
  selected: Set<string>;
  reveal: boolean;
  graded: boolean;
}

function selfTest(q: Question, revealAll: boolean, tests: Map<string, SelfTest>) {
  const box = el('div', 'stack');
  const options = displayOptions(q);
  const key = keyOf(q);
  const state = tests.get(key) ?? { selected: new Set<string>(), reveal: false, graded: false };
  function show(graded: boolean) {
    state.reveal = true;
    state.graded = graded;
    tests.set(key, state);
    render();
    box.querySelector<HTMLButtonElement>('button.link')?.focus({ preventScroll: true });
  }
  function render() {
    const reveal = revealAll || state.reveal;
    const picks = [...state.selected];
    const list = choices(q, options, picks, reveal, id => {
      tests.set(key, state);
      if (state.selected.has(id)) state.selected.delete(id);
      else state.selected.add(id);
      if (q.mode === 'single') return show(true);
      // Keep the actual focused button, not just its visual state.
      const option = list.children[options.findIndex(o => o.origId === id)];
      const selected = state.selected.has(id);
      option.classList.toggle('picked', selected);
      option.setAttribute('aria-pressed', String(selected));
      submit.disabled = !state.selected.size;
    });
    box.replaceChildren(list);
    if (reveal) {
      if (state.graded && q.kind === 'choice') {
        const { correct } = judgeChoiceQuestion(q, picks);
        box.append(el('strong', correct ? 'right' : 'wrong', correct ? '自测正确' : '自测错误'));
      }
      box.append(explanation(q, options));
      if (!revealAll) box.append(button('重新自测', () => {
        state.selected.clear();
        state.reveal = state.graded = false;
        tests.delete(key);
        render();
        box.querySelector('button')?.focus({ preventScroll: true });
      }, 'link'));
      return;
    }
    const submit = q.mode === 'multiple'
      ? button('确认提交', () => show(true), 'primary', !picks.length)
      : button('查看答案与解析', () => show(false), 'link');
    box.append(row(submit));
  }
  render();
  return box;
}

function stageSheet(app: AppState, questions: Question[], template: PrintTemplate) {
  const sheet = document.createDocumentFragment();
  sheet.append(el('h1', '', `错题练习 · ${questions.length} 题`));
  const key = el('section', 'answer-key', el('h1', '', '答案与解析'));
  questions.forEach((q, index) => {
    const article = el('article', '', stem(q, index + 1), choices(q, displayOptions(q), [], false));
    if (template === 'with_explanations') {
      article.append(explanation(q));
      const note = app.stats[keyOf(q)].note;
      if (note) article.append(el('h3', '', '个人笔记'), rich(note));
    } else {
      article.append(el('div', `answer-lines ${q.kind}`));
      if (template === 'answer_key_end') key.append(el('article', '', el('h2', '', `第 ${index + 1} 题`), explanation(q)));
    }
    sheet.append(article);
  });
  if (template === 'answer_key_end') sheet.append(key);
  return sheet;
}

// Only the current generation may publish or clear the shared print target.
let activePrint: symbol | undefined;

async function printSheet(app: AppState, questions: Question[], template: PrintTemplate, signal: AbortSignal) {
  if (signal.aborted || !questions.length) return;
  if (activePrint) {
    toast('正在准备打印，请稍候。');
    return;
  }
  const target = document.getElementById('print-sheet')!;
  const job = activePrint = Symbol();
  function cleanup() {
    if (activePrint !== job) return;
    activePrint = undefined;
    signal.removeEventListener('abort', cleanup);
    window.removeEventListener('pagehide', cleanup);
    window.removeEventListener('afterprint', cleanup);
    document.body.classList.remove('pq-printing');
    target.replaceChildren();
    target.className = '';
  }
  signal.addEventListener('abort', cleanup, { once: true });
  window.addEventListener('pagehide', cleanup, { once: true });
  try {
    const sheet = stageSheet(app, questions, template);
    const images = [...sheet.querySelectorAll('img')];
    const decoded = await Promise.allSettled(images.map(async img => {
      img.loading = 'eager';
      await img.decode();
    }));
    if (activePrint !== job) return;
    const failed = decoded.filter(result => result.status === 'rejected').length;
    if (failed && !await confirmDialog('部分配图加载失败', `${failed} 张配图可能无法打印。仍要继续打印吗？`)) return;
    if (activePrint !== job) return;
    await document.fonts.ready;
    if (activePrint !== job) return;
    target.className = template;
    target.replaceChildren(sheet);
    // 打印时展开所有解析：不支持 ::details-content 的浏览器不会输出折叠正文。
    target.querySelectorAll<HTMLDetailsElement>('details.exp-pitfall-toggle, details.exp-detail-toggle')
      .forEach(item => { item.open = true; });
    document.body.classList.add('pq-printing');
    window.addEventListener('afterprint', cleanup, { once: true });
    window.print();
  } catch (error) {
    if (activePrint === job) toast(`打印失败：${error}`);
  } finally {
    // Suppressed print requests return without dispatching afterprint.
    cleanup();
  }
}

export async function wrongbookView(app: AppState, root: HTMLElement, signal: AbortSignal) {
  signal.addEventListener('abort', () => flushNoteDrafts(app), { once: true });
  const subjectIds = new Set(app.subjectBankIds());
  if (!subjectIds.size) {
    root.append(emptySubject(app));
    return;
  }
  const keys: string[] = [];
  const ids = new Set<string>();
  for (const key in app.stats) {
    if (!app.stats[key].inWrongBook || isOrphanKey(key)) continue;
    const id = parseQuestionKey(key)?.bankId;
    if (!id || !subjectIds.has(id)) continue;
    keys.push(key);
    ids.add(id);
  }
  const banks = await app.ensureBanksLoaded([...ids]);
  if (signal.aborted) return;
  const pool = banks.flatMap(b => b.questions.filter(q => app.stats[keyOf(q)]?.inWrongBook));
  const { prefs } = app;
  const selected = new Set<string>();
  const tests = new Map<string, SelfTest>();
  const checks = new Map<string, HTMLInputElement>();
  const filters = el('div', 'row filters');
  const results = el('div', 'stack');
  const actions = el('div', 'row');
  const drill = el('div', 'between');
  let page = 1;
  let keyword = '', bank = '', kind = '', reason = '', order = 'recent', scope = 'choice';
  const record = (q: Question) => app.stats[keyOf(q)];
  let matches: Question[] = [];
  let drills: Question[] = [];
  const edited = new Set<Question>();
  const query = search('搜索题干、选项、解析或笔记', 180, v => {
    keyword = v;
    resetFilters();
  });
  signal.addEventListener('abort', query.cancel, { once: true });
  function filter() {
    if (!query.flush()) resetFilters();
  }
  function resetFilters() {
    page = 1;
    selected.clear();
    render();
  }
  function refreshActions() {
    if (query.flush()) return;
    if (!edited.size) return;
    flushNoteDrafts(app);
    // A saved note can stop matching even if the search text hasn't changed.
    if (keyword) {
      for (const q of edited) {
        if (!matchesKeyword(q, keyword, record(q).note)) return render();
      }
    }
    edited.clear();
  }
  const startDrill = button('', () => {
    refreshActions();
    if (drills.length) app.drill(drills, '错题抽练', 'random', prefs.wbDrillTier || 'all');
  }, 'primary');
  function updateDrill() {
    drills = scope ? matches.filter(q => q.kind === scope) : matches;
    startDrill.textContent = `开始错题抽练（${drills.length} 题可用）`;
    startDrill.disabled = !drills.length;
  }
  const drillScope = select('抽练范围', [['choice', '不含证明题'], ['proof', '专练证明题'], ['', '全部混合']], scope, v => {
    scope = v;
    refreshActions();
    updateDrill();
  });
  drill.append(row(el('strong', '', '错题抽练'), drillScope,
    select('抽练题量', [5, 10, 20, 30, 50, 0].map(n => [String(n), n ? `${n} 题` : '全部']), String(prefs.wbDrillTier), v => {
      prefs.wbDrillTier = Number(v);
      void app.savePrefs();
    })), startDrill);
  const batch = button('', async () => {
    refreshActions();
    const keys = [...selected];
    if (!keys.length || !await confirmDialog('批量移除？', `将从错题本移除所选 ${keys.length} 题，保留笔记和作答历史。`)) return;
    if (signal.aborted) return;
    app.removeWrong(keys, false);
    for (const key of keys) selected.delete(key);
    render();
  });
  const selectAll = button('', () => {
    refreshActions();
    if (selected.size === matches.length) selected.clear();
    else for (const q of matches) selected.add(keyOf(q));
    for (const [key, input] of checks) input.checked = selected.has(key);
    updateSelection();
  });
  function updateSelection() {
    batch.textContent = `批量移除（${selected.size}）`;
    batch.disabled = !selected.size;
    selectAll.textContent = selected.size && selected.size === matches.length ? '取消全选' : '全选筛选结果';
    selectAll.disabled = !matches.length;
  }
  const count = muted('');
  const reveal = button('', () => {
    prefs.wbRevealAll = !prefs.wbRevealAll;
    void app.savePrefs();
    if (!query.flush()) render();
  });
  const print = button('打印 / 导出 PDF', () => {
    refreshActions();
    const questions = matches;
    if (questions.length) printModal(template => printSheet(app, questions, template, signal));
  });
  const clear = button('清空错题本', async () => {
    refreshActions();
    if (!await confirmDialog('清空当前学科错题本？', '包括当前学科未显示的错题。保留笔记和作答历史，清空不可撤销。')) return;
    if (signal.aborted) return;
    app.removeWrong(keys.filter(key => app.stats[key].inWrongBook), false);
    selected.clear();
    render();
  }, 'danger');
  actions.append(count, reveal, print, selectAll, batch, clear);
  function render() {
    flushNoteDrafts(app);
    edited.clear();
    drillScope.value = scope;
    matches = pool.filter(q => record(q).inWrongBook && (!bank || q.bankId === bank) && (!kind || q.kind === kind)
      && (!reason || record(q).wrongReason === reason) && matchesKeyword(q, keyword, record(q).note));
    if (order === 'recent') matches.sort((a, b) => record(b).addedAt - record(a).addedAt);
    if (order === 'wrong') matches.sort((a, b) => record(b).totalWrong - record(a).totalWrong);
    const pages = Math.ceil(matches.length / pageSize);
    page = Math.min(page, pages || 1);
    const start = (page - 1) * pageSize;
    if (selected.size) {
      const matching = new Set<string>();
      for (const q of matches) matching.add(keyOf(q));
      for (const key of selected) if (!matching.has(key)) selected.delete(key);
    }
    updateDrill();
    updateSelection();
    count.textContent = `筛选到 ${matches.length} 题`;
    reveal.textContent = prefs.wbRevealAll ? '切换遮罩自测' : '展开全部答案';
    print.disabled = !matches.length;
    clear.disabled = !keys.some(key => app.stats[key].inWrongBook);
    checks.clear();
    results.replaceChildren();
    if (!matches.length) results.append(el('div', 'panel empty', '当前没有符合条件的错题。'));
    matches.slice(start, start + pageSize).forEach((q, i) => {
      const rec = record(q);
      const key = keyOf(q);
      const check = toggle('选择', selected.has(key), checked => {
        refreshActions();
        if (!checks.has(key)) return;
        if (checked) selected.add(key); else selected.delete(key);
        checks.get(key)!.checked = checked;
        updateSelection();
      });
      checks.set(key, check.querySelector('input')!);
      const favorite = chip(rec.isFavorite ? '★ 已收藏' : '☆ 收藏', rec.isFavorite, () => {
        const active = app.toggleFavorite(q);
        favorite.textContent = active ? '★ 已收藏' : '☆ 收藏';
        favorite.setAttribute('aria-pressed', String(active));
      });
      favorite.classList.add('favorite');
      function remove(master: boolean) {
        refreshActions();
        if (!checks.has(key)) return;
        if (master) app.toggleMastered(q);
        else app.removeWrong([key]);
        render();
        const inputs = results.querySelectorAll('input');
        (inputs[Math.min(i, inputs.length - 1)] ?? query).focus();
      }
      results.append(el('article', 'panel stack', el('div', 'between',
        row(check, muted(`${q.bankTitle} · ${q.id} · ${rec.wrongReason === 'manual' ? '手动' : '自动'}入本 · 错 ${rec.totalWrong} 次`),
          el('span', 'pill', `再连对 ${2 - rec.wbRightStreak} 次毕业`)),
        row(favorite, button('✓ 标为已掌握', () => remove(true), 'chip'),
          button('移出错题本', () => remove(false), 'link danger'))),
        stem(q, start + i + 1), selfTest(q, prefs.wbRevealAll, tests), noteEditor(app, q, () => edited.add(q))));
    });
    results.append(pager(page, pages, next => {
      if (query.flush()) return;
      page = next;
      render();
      results.querySelector('input')?.focus({ preventScroll: true });
      root.scrollIntoView();
    }));
  }
  filters.append(query,
    select('题库', [['', '全部题库'], ...banks.map(b => [b.bankId, b.title] as [string, string])], bank, v => { bank = v; filter(); }),
    select('题型', [['', '全部题型'], ['choice', '选择题'], ['proof', '证明题']], kind, v => { kind = v; scope = v; filter(); }),
    select('入本原因', [['', '全部原因'], ['auto', '自动入本'], ['manual', '手动入本']], reason, v => { reason = v; filter(); }),
    select('排序', [['recent', '最近加入'], ['wrong', '错误最多'], ['original', '原卷顺序']], order, v => { order = v; filter(); }));
  root.append(el('h1', '', '错题本'), el('section', 'panel stack', drill, muted('遮罩自测不更新记录。进入错题抽练，连续答对两次即可毕业。'), filters, actions), results);
  if (keys.length > pool.length) filters.before(muted(`${keys.length - pool.length} 道错题缺少对应题库或题号，请检查题库。`));
  render();
}
