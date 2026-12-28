import { getMasteryStatus, isDueForReview } from '../domain/spaced-repetition';
import type { Question } from '../types';
import type { AppState } from './state';
import { button, el, muted, pager, row, search, select } from './dom';
import { chapterOf, displayOptions, keyOf } from './round';
import { choices, explanation, matchesKeyword, stem } from './question';

const levels = { unseen: '未做', learning: '学习中', mastered: '已掌握', shaky: '易错', wrongbook: '错题本', due: '待复习' };
const pageSize = 20;

export async function browseView(app: AppState, root: HTMLElement, signal: AbortSignal) {
  const banks = await app.ensureBanksLoaded([...app.entries.keys()]);
  if (signal.aborted) return;
  const questions = banks.flatMap(b => b.questions);
  const filters = el('div', 'row filters');
  const results = el('div', 'stack');
  const actions = el('div', 'between');
  const scopes = row();
  let bank = '', chapter = '', tag = '', kind = '', level = '', keyword = '';
  let page = 1;
  const expanded = new Set<string>();
  let matches: Question[] = [];
  const query = search('检索题号、题干、选项、解析或笔记', 200, v => {
    keyword = v;
    page = 1;
    render();
  });
  signal.addEventListener('abort', query.cancel, { once: true });
  function start(sequential: boolean) {
    query.flush();
    if (!matches.length) return;
    if (sequential) app.drill(matches, '检索 · 顺序刷题', 'sequential');
    else app.drill(matches, '检索 · 随机刷题');
  }
  const count = muted('');
  const sequential = button('顺序刷题', () => start(true));
  const random = button('随机刷题', () => start(false), 'primary');
  actions.append(count, row(sequential, random));
  function filter() {
    page = 1;
    if (!query.flush()) render();
  }
  function updateScopes() {
    const categories = new Map<string, string>();
    const tags = new Set<string>();
    for (const q of questions) {
      if (bank && bank !== q.bankId) continue;
      categories.set(chapterOf(q), banks.length > 1 && !bank ? `${q.bankTitle} · ${q.category}` : q.category);
      for (const t of q.tags) tags.add(t);
    }
    scopes.replaceChildren(
      select('章节', [['', '全部章节'], ...categories], chapter, v => { chapter = v; filter(); }),
      select('标签', [['', '全部标签'], ...Array.from(tags, t => [t, t] as [string, string])], tag, v => { tag = v; filter(); }));
  }
  function render() {
    const now = Date.now();
    matches = questions.filter(q => {
      if ((bank && q.bankId !== bank) || (chapter && chapterOf(q) !== chapter) || (tag && !q.tags.includes(tag))) return false;
      if (kind && kind !== q.kind && kind !== q.mode) return false;
      const rec = app.stats[keyOf(q)];
      if (level === 'due' ? !isDueForReview(rec, now) : level && getMasteryStatus(rec, 0) !== level) return false;
      return matchesKeyword(q, keyword, rec?.note);
    });
    count.textContent = `共 ${matches.length} 题 · 按当前筛选结果开始`;
    sequential.disabled = random.disabled = !matches.length;
    const pages = Math.ceil(matches.length / pageSize);
    page = Math.min(page, pages || 1);
    results.replaceChildren();
    if (!matches.length) results.append(el('div', 'panel empty', '没有匹配的题目，请调整筛选。'));
    const start = (page - 1) * pageSize;
    matches.slice(start, start + pageSize).forEach((q, index) => {
      const key = keyOf(q);
      const rec = app.stats[key];
      const status = el('span', 'pill', levels[getMasteryStatus(rec, 0)] + (isDueForReview(rec, now) ? ' · 待复习' : ''));
      const answer = el('div');
      const expand = button('', () => {
        if (expanded.has(key)) expanded.delete(key);
        else expanded.add(key);
        updateAnswer();
      }, 'link');
      function updateAnswer() {
        const open = expanded.has(key);
        if (open) answer.append(explanation(q));
        else answer.replaceChildren();
        expand.textContent = open ? '收起答案与解析' : '展开答案与解析';
        expand.setAttribute('aria-expanded', String(open));
      }
      updateAnswer();
      const bookmark = button(rec?.inWrongBook ? '已在错题本' : '加入错题本', () => {
        if (query.flush() && !matches.includes(q)) return;
        app.addWrong(q);
        if (level || !bookmark.isConnected) {
          render();
          const links = results.querySelectorAll<HTMLButtonElement>('button[aria-expanded]');
          (links[Math.min(index, links.length - 1)] ?? query).focus();
        } else {
          const updated = app.stats[key];
          status.textContent = levels[getMasteryStatus(updated, 0)] + (isDueForReview(updated, Date.now()) ? ' · 待复习' : '');
          bookmark.textContent = '已在错题本';
          bookmark.disabled = true;
          expand.focus({ preventScroll: true });
        }
      }, '', rec?.inWrongBook);
      results.append(el('article', 'panel stack', el('div', 'between', muted(`${q.bankTitle} · ${q.id} ${q.sourceRef}`),
        status), stem(q, start + index + 1), choices(q, displayOptions(q), [], false),
        el('div', 'between', expand, bookmark), answer));
    });
    results.append(pager(page, pages, next => {
      if (query.flush()) return;
      page = next;
      render();
      results.querySelector<HTMLButtonElement>('button[aria-expanded]')?.focus({ preventScroll: true });
      root.scrollIntoView();
    }));
  }
  filters.append(query,
    select('题库', [['', '全部题库'], ...banks.map(b => [b.bankId, b.title] as [string, string])], bank, v => {
      bank = v;
      chapter = tag = '';
      updateScopes();
      filter();
    }), scopes,
    select('题型', [['', '全部题型'], ['choice', '选择题'], ['single', '单选'], ['multiple', '多选'], ['proof', '证明题']], kind, v => { kind = v; filter(); }),
    select('掌握状态', [['', '全部状态'], ...Object.entries(levels)], level, v => { level = v; filter(); }));
  root.append(el('h1', '', '题库浏览'), el('section', 'panel stack', filters, actions), results);
  updateScopes();
  render();
}
