import { getMasteryStatus, isDueForReview } from '../domain/spaced-repetition';
import type { AttemptLogEntry, AttemptOutcome, Question } from '../types';
import type { AppState } from './state';
import { emptySubject } from './subjects';
import { button, el, muted, pager, row, search, select } from './dom';
import { chapterOf, displayOptions, keyOf } from './round';
import { choices, explanation, matchesKeyword, stem } from './question';

const levels = {
  favorite: '⭐ 收藏夹',
  today: '今日已完成',
  today_wrong: '今日做错/不会',
  done: '全部已做',
  unseen: '未做',
  learning: '学习中',
  mastered: '已掌握',
  shaky: '易错',
  wrongbook: '错题本',
  due: '待复习',
};
const masteryLabels: Record<string, string> = {
  unseen: '未做', learning: '学习中', mastered: '已掌握', shaky: '易错', wrongbook: '错题本', due: '待复习',
};
const outcomeLabels: Record<AttemptOutcome, string> = { right: '今日答对', wrong: '今日答错', dont_know: '今日不会做' };
const pageSize = 20;

export interface TodayQuestionSummary {
  count: number;
  lastTs: number;
  lastOutcome: AttemptOutcome;
  hasWrong: boolean;
}

function localDateKey(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 汇总当天（本地日期）每道作答题目的次数、最近时间与最近结果。 */
export function summarizeTodayAttempts(log: readonly AttemptLogEntry[], now = Date.now()): Map<string, TodayQuestionSummary> {
  const today = localDateKey(now);
  const map = new Map<string, TodayQuestionSummary>();
  for (const entry of log) {
    if (!entry || localDateKey(entry.ts) !== today) continue;
    const prev = map.get(entry.key);
    const isWrong = entry.outcome !== 'right';
    if (!prev) {
      map.set(entry.key, { count: 1, lastTs: entry.ts, lastOutcome: entry.outcome, hasWrong: isWrong });
    } else {
      prev.count += 1;
      if (isWrong) prev.hasWrong = true;
      if (entry.ts >= prev.lastTs) {
        prev.lastTs = entry.ts;
        prev.lastOutcome = entry.outcome;
      }
    }
  }
  return map;
}

export async function browseView(app: AppState, root: HTMLElement, signal: AbortSignal) {
  const ids = app.subjectBankIds();
  if (!ids.length) {
    app.browseInitialLevel = '';
    root.append(emptySubject(app));
    return;
  }
  const banks = await app.ensureBanksLoaded(ids);
  if (signal.aborted) return;
  const questions = banks.flatMap(b => b.questions);
  const filters = el('div', 'row filters');
  const results = el('div', 'stack');
  const actions = el('div', 'between');
  const scopes = row();
  let bank = '', chapter = '', tag = '', kind = '', keyword = '';
  let level = app.browseInitialLevel;
  app.browseInitialLevel = '';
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
    const title = level === 'favorite' ? '收藏夹重练' : level === 'today' ? '今日已完成重练'
      : level === 'today_wrong' ? '今日错题重练' : sequential ? '检索 · 顺序刷题' : '检索 · 随机刷题';
    if (sequential) app.drill(matches, title, 'sequential');
    else app.drill(matches, title);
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
    const todayKey = localDateKey(now);
    const todayMap = summarizeTodayAttempts(app.log, now);
    matches = questions.filter(q => {
      if ((bank && q.bankId !== bank) || (chapter && chapterOf(q) !== chapter) || (tag && !q.tags.includes(tag))) return false;
      if (kind && kind !== q.kind && kind !== q.mode) return false;
      const key = keyOf(q);
      const rec = app.stats[key];
      const todayInfo = todayMap.get(key);
      if (level === 'favorite') {
        if (!rec?.isFavorite) return false;
      } else if (level === 'today') {
        const practicedToday = Boolean(todayInfo) || (Boolean(rec && rec.attempts > 0 && rec.lastPracticedAt > 0) && localDateKey(rec!.lastPracticedAt) === todayKey);
        if (!practicedToday) return false;
      } else if (level === 'today_wrong') {
        if (!todayInfo || !todayInfo.hasWrong) return false;
      } else if (level === 'done') {
        if (!rec || rec.attempts <= 0) return false;
      } else if (level === 'due' ? !isDueForReview(rec, now) : level && getMasteryStatus(rec, 0) !== level) {
        return false;
      }
      return matchesKeyword(q, keyword, rec?.note);
    });
    if (level === 'favorite') {
      matches.sort((a, b) => (app.stats[keyOf(b)]?.favoritedAt ?? 0) - (app.stats[keyOf(a)]?.favoritedAt ?? 0));
    } else if (level === 'today' || level === 'today_wrong') {
      matches.sort((a, b) => {
        const ka = keyOf(a), kb = keyOf(b);
        const ta = todayMap.get(ka)?.lastTs ?? app.stats[ka]?.lastPracticedAt ?? 0;
        const tb = todayMap.get(kb)?.lastTs ?? app.stats[kb]?.lastPracticedAt ?? 0;
        return tb - ta;
      });
    }
    count.textContent = `共 ${matches.length} 题 · 按当前筛选结果开始`;
    sequential.disabled = random.disabled = !matches.length;
    const pages = Math.ceil(matches.length / pageSize);
    page = Math.min(page, pages || 1);
    results.replaceChildren();
    if (!matches.length) {
      results.append(el('div', 'panel empty', level === 'favorite' ? '收藏夹还是空的，做题或浏览时点「☆ 收藏」即可收藏经典好题。'
        : level === 'today' ? '今天还没有已完成的题目，去刷几道再来查看吧。' : '没有匹配的题目，请调整筛选。'));
    }
    const start = (page - 1) * pageSize;
    matches.slice(start, start + pageSize).forEach((q, index) => {
      const key = keyOf(q);
      const status = el('span', 'pill');
      const todayInfo = todayMap.get(key);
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
      const favorite = button('', () => change('favorite'), 'chip favorite');
      const mastery = button('', () => change('mastery'), 'chip mastered');
      const bookmark = button('', () => change('wrongbook'));
      function updateStatus() {
        const rec = app.stats[key];
        const state = getMasteryStatus(rec, 0);
        const currentTime = Date.now();
        const mastered = getMasteryStatus(rec, currentTime) === 'mastered';
        const times = todayInfo && todayInfo.count > 1 ? ` ×${todayInfo.count}` : '';
        const today = todayInfo ? `${outcomeLabels[todayInfo.lastOutcome]}${times} · ` : '';
        status.textContent = (rec?.isFavorite ? '⭐ ' : '') + today + masteryLabels[state] + (isDueForReview(rec, currentTime) ? ' · 待复习' : '');
        status.classList.toggle('mastered', mastered);
        status.classList.toggle('favorite', !!rec?.isFavorite);
        favorite.textContent = rec?.isFavorite ? '★ 已收藏' : '☆ 收藏';
        favorite.setAttribute('aria-pressed', String(!!rec?.isFavorite));
        mastery.textContent = mastered ? '取消掌握' : '✓ 标为已掌握';
        mastery.setAttribute('aria-pressed', String(mastered));
        bookmark.textContent = rec?.inWrongBook ? '已在错题本' : '加入错题本';
        bookmark.disabled = !!rec?.inWrongBook;
      }
      function change(action: 'favorite' | 'mastery' | 'wrongbook') {
        if (query.flush() && !matches.includes(q)) return;
        if (action === 'favorite') app.toggleFavorite(q);
        else if (action === 'mastery') app.toggleMastered(q);
        else app.addWrong(q);
        const refilter = action === 'favorite' ? level === 'favorite' : level in masteryLabels;
        if (refilter || !bookmark.isConnected) {
          render();
          const links = results.querySelectorAll<HTMLButtonElement>('button[aria-expanded]');
          (links[Math.min(index, links.length - 1)] ?? query).focus();
        } else {
          updateStatus();
          if (action === 'wrongbook') expand.focus({ preventScroll: true });
        }
      }
      updateStatus();
      results.append(el('article', 'panel stack', el('div', 'between', muted(`${q.bankTitle} · ${q.id} ${q.sourceRef}`),
        status), stem(q, start + index + 1), choices(q, displayOptions(q), [], false),
        el('div', 'between', expand, row(favorite, mastery, bookmark)), answer));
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
