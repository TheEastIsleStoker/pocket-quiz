import { computeChapterMastery, computeLast14DaysActivity, computeStudyStreak, computeTodayStats, computeWeakestTags } from '../domain/analytics';
import { getMasteryStatus, isDueForReview } from '../domain/spaced-repetition';
import { makeQuestionKey, parseQuestionKey } from '../types';
import type { BankManifestEntry, Question, SessionConfig } from '../types';
import { ALL_SUBJECTS, isOrphanKey, subjectOfEntry } from './state';
import { emptySubject, subjectChoices, switchSubject } from './subjects';
import type { AppState } from './state';
import { button, chip, el, muted, percent, progress, row, search, toggle } from './dom';
import { candidates, cursorKey, keyOf, modeNames } from './round';
import { confirmDialog, dataModal } from './modals';
import { toast } from './toast';

const modes = [
  ['random', '🎲', '智能加权，及时反馈'], ['sequential', '📖', '按原卷顺序接着练'], ['exam', '📝', '限时作答，交卷评分'],
] as const;
const proofModes = [['no_proof', '不含证明题'], ['only_proof', '专练证明题'], ['mixed', '全题型混合']] as const;

let advancedFiltersOpen = false;
let activityOpen = false;
let diagTab: 'chapters' | 'tags' = 'chapters';

function activity(app: AppState, now: number, scope: Set<string>, overview: HTMLElement) {
  const { prefs } = app;
  const log = app.log.filter(a => scope.has(a.bankId));
  const today = computeTodayStats(log, now, prefs.dailyGoal);
  const days = computeLast14DaysActivity(log, now);
  const max = Math.max(1, ...days.map(d => d.count));
  const bars = el('div', 'activity');
  for (const day of days) {
    const fill = el('i');
    fill.style.height = percent(day.count / max);
    const bar = el('div', 'day', el('div', 'track', fill), day.date === today.date ? '今' : day.label.slice(3));
    bar.title = `${day.date} · 练习 ${day.count} 题，答对 ${day.right} 题`;
    bar.setAttribute('aria-label', bar.title);
    bars.append(bar);
  }
  const goal = el('input');
  goal.type = 'number';
  goal.min = '1';
  goal.max = '9999';
  goal.value = String(prefs.dailyGoal);
  goal.setAttribute('aria-label', '每日目标');
  goal.onchange = () => {
    if (goal.value && goal.checkValidity()) {
      prefs.dailyGoal = goal.valueAsNumber;
      void app.savePrefs();
      app.refresh();
    } else goal.value = String(prefs.dailyGoal);
  };
  const ring = el('div', 'ring', el('strong', '', `${today.goalPercent}%`));
  ring.style.setProperty('--filled', `${today.goalPercent}%`);
  const goalInfo = el('div', 'goal', row(el('strong', '', String(today.count)), muted('/'), goal, muted('题')),
    muted(`今日正确率 ${today.count ? percent(today.accuracy) : '—'}`));
  if (today.count) goalInfo.append(button('查看今日题目 →', () => app.openBrowse('today'), 'link'));
  const chart = el('details', 'activity-chart-toggle', el('summary', '', '📊 近 14 天练习量'), bars);
  chart.open = activityOpen;
  chart.ontoggle = () => { activityOpen = chart.open; };
  return el('section', 'panel activity-panel stack',
    el('div', 'between', el('h2', '', '今日学习'), el('span', 'pill', `连续 ${computeStudyStreak(log, now)} 天`)),
    row(ring, goalInfo), overview, chart);
}

function overview(app: AppState, entries: BankManifestEntry[], now: number) {
  const selected = new Set(entries.map(e => e.bankId));
  const total = entries.reduce((n, e) => n + e.totalCount, 0);
  const values = { unseen: total, learning: 0, mastered: 0, shaky: 0, wrongbook: 0 };
  const labels = { mastered: '已掌握', learning: '学习中', wrongbook: '错题本', shaky: '易错', unseen: '未做' };
  let due = 0;
  let done = 0;
  let favorites = 0;
  const dueBanks = new Set<string>();
  const studied = new Set<string>();
  for (const key in app.stats) {
    const rec = app.stats[key];
    if (isOrphanKey(key)) continue;
    const id = parseQuestionKey(key)?.bankId;
    if (!id || !selected.has(id)) continue;
    if (rec.isFavorite) favorites++;
    if (rec.attempts > 0) { done++; studied.add(id); }
    if (isDueForReview(rec, now)) { due++; dueBanks.add(id); }
    // Review due dates overlap mastery; show the underlying level in this bar.
    const level = getMasteryStatus(rec, 0);
    if (level !== 'unseen' && level !== 'due') { values.unseen--; values[level]++; }
  }
  done = Math.min(total, done);
  values.unseen = Math.max(0, values.unseen);
  const bar = el('div', 'mastery');
  const legend = el('div', 'legend');
  legend.append(row(el('i', 'done'), '已做', el('strong', '', String(done))));
  for (const key of Object.keys(labels) as (keyof typeof labels)[]) {
    const segment = el('i', key);
    segment.style.flexGrow = String(values[key]);
    bar.append(segment);
    legend.append(row(el('i', key), labels[key], el('strong', '', String(values[key]))));
  }
  const review = button('开始复习', async () => {
    const banks = await app.ensureBanksLoaded([...dueBanks]);
    if (review.isConnected && app.view === 'home') await app.drill(banks.flatMap(b => b.questions.filter(q => isDueForReview(app.stats[keyOf(q)], Date.now()))), '今日到期复习');
  }, 'primary', !due);
  const card = el('div', 'overview',
    bar, legend, el('div', 'between due', el('strong', '', `🔔 今日待复习 · ${due} 题`), review),
    el('div', 'between due favorite', el('strong', '', `⭐ 收藏夹 · ${favorites} 题`),
      button('查看收藏 →', () => app.openBrowse('favorite'), '', !favorites)));
  return { done, total, studied, panel: activity(app, now, selected, card) };
}

async function diagnostics(app: AppState, node: HTMLElement, entries: BankManifestEntry[], studied: Set<string>) {
  const ids = entries.map(e => e.bankId);
  const banks = await app.ensureBanksLoaded(ids.filter(id => studied.has(id)));
  if (!node.isConnected) return;
  const questions = banks.flatMap(b => b.questions);
  const tabs = el('div', 'segmented');
  const list = el('div', 'diagnostics');
  const more = row();
  node.replaceChildren(el('div', 'between', el('h2', '', '薄弱点诊断'), tabs), list, more);
  type Item = { name: string; rate: number; bankId?: string; category?: string };
  function chapters(): Item[] {
    const stats = new Map(computeChapterMastery(questions, app.stats).map(c => [c.scopedKey, c]));
    return entries.flatMap(e => e.categories.map(({ name }) => {
      const c = stats.get(makeQuestionKey(e.bankId, name));
      return { name: ids.length > 1 ? `${e.title} · ${name}` : name, category: name, bankId: e.bankId,
        rate: c?.mastery ?? 0, attempted: !!c?.attempted };
    })).sort((a, b) => Number(b.attempted) - Number(a.attempted) || a.rate - b.rate);
  }
  function show(tab: typeof diagTab) {
    diagTab = tab;
    tabs.replaceChildren(chip('章节掌握度', tab === 'chapters', () => show('chapters')),
      chip('易错考点', tab === 'tags', () => show('tags')));
    const items: Item[] = tab === 'chapters' ? chapters()
      : computeWeakestTags(questions, app.stats).map(t => ({ name: t.tag, rate: t.errorRate }));
    function draw(expanded: boolean) {
      list.replaceChildren();
      more.replaceChildren();
      if (!entries.length) list.append(muted(`导入「${app.currentSubject}」题库并开始作答后，将在这里展示薄弱章节与考点。`));
      else if (!items.length) list.append(muted('作答后将在这里展示薄弱项。'));
      for (const item of expanded ? items : items.slice(0, 5)) {
        const target = button('专项突破', async () => {
          const loaded = await app.ensureBanksLoaded(item.bankId ? [item.bankId] : ids);
          if (!target.isConnected || app.view !== 'home') return;
          const pool = loaded.flatMap(b => b.questions.filter(q =>
            item.bankId ? q.category === item.category : q.tags.includes(item.name)));
          await app.drill(pool, item.name, 'random', app.prefs.selectedTier);
        }, 'link');
        const label = el('strong', '', item.name);
        label.title = item.name;
        list.append(el('div', 'weak', row(label, muted(percent(item.rate)), target), progress(item.rate)));
      }
      if (items.length > 5) more.append(button(expanded ? '收起' : `展开全部 (${items.length})`, () => draw(!expanded), 'link'));
    }
    draw(false);
  }
  show(diagTab);
}

function multi(values: string[], value: string) {
  return values.includes(value) ? values.filter(v => v !== value) : [...values, value];
}

function filters(app: AppState, entries: BankManifestEntry[], update: () => void) {
  const p = app.prefs;
  const filters = el('div', 'stack');
  const redraw = () => {
    update();
    filters.replaceChildren(filtersView());
  };
  function filtersView() {
    const proof = row(...proofModes.map(([id, label]) => chip(label, p.proofMode === id, () => {
      p.proofMode = id;
      p.selectedOriginTypes = ['all'];
      redraw();
    })));
    const group = (title: string, choices: [string, string][], key: 'selectedScopedCats' | 'selectedOriginTypes') => {
      const change = (value: string) => {
        const next = value === 'all' ? [] : multi(p[key].filter(v => v !== 'all'), value);
        p[key] = next.length ? next : ['all'];
        redraw();
      };
      return el('div', 'filter-group', el('h3', '', title), row(...([['all', '全部'], ...choices]).map(([id, label]) =>
        chip(label, p[key].includes(id), () => change(id)))));
    };
    const categories = entries.flatMap(e => e.categories.map(c => [makeQuestionKey(e.bankId, c.name),
      `${entries.length > 1 ? `${e.title} · ` : ''}${c.name}`] as [string, string]));
    const proofMode = app.config().proofMode;
    const origins = [...new Set(entries.flatMap(e => e.originTypes.map(o => o.name)))].filter(o =>
      proofMode === 'mixed' || (proofMode === 'only_proof') === (o === '证明题'));
    const names = [...new Set(entries.flatMap(e => e.tags.map(t => t.name)))];
    const chips = el('div', 'row tags');
    const all = chip('全部', !app.tags.length, () => {
      app.tags = [];
      for (const node of tags) node.setAttribute('aria-pressed', 'false');
      all.setAttribute('aria-pressed', 'true');
      update();
    });
    const tags = names.map(tag => {
      const node = chip(tag, app.tags.includes(tag), () => {
        app.tags = multi(app.tags, tag);
        node.setAttribute('aria-pressed', String(app.tags.includes(tag)));
        all.setAttribute('aria-pressed', String(!app.tags.length));
        update();
      });
      return node;
    });
    const renderTags = (term = '') => {
      chips.replaceChildren(all, ...tags.filter((_, i) => names[i].toLowerCase().includes(term)));
    };
    renderTags();
    const section = el('div', 'stack');
    if (entries.some(e => e.proofCount)) section.append(el('div', 'filter-group', el('h3', '', '题型范围'), proof));
    section.append(group('章节', categories, 'selectedScopedCats'));
    if (names.length) section.append(el('div', 'filter-group', el('h3', '', '考点标签'),
      el('div', 'tag-filter', ...(names.length > 12 ? [search('查找考点', 120, renderTags)] : []), chips)));
    if (origins.length) section.append(group('原卷题型', origins.map(o => [o, o]), 'selectedOriginTypes'));
    return section;
  }
  filters.append(filtersView());
  return filters;
}

async function launchControls(app: AppState, entries: BankManifestEntry[], box: HTMLElement, epoch: number) {
  const c = app.config();
  const p = app.prefs;
  const isExam = c.mode === 'exam';
  const field = isExam ? 'examTier' : 'selectedTier';
  const controls = el('div', 'stack');
  box.replaceChildren(controls);
  let total = entries.reduce((sum, e) => sum + (c.proofMode === 'mixed' ? e.totalCount : c.proofMode === 'only_proof' ? e.proofCount : e.choiceCount), 0);
  if (c.tags.length || !c.selectedScopedCats.includes('all') || !c.originTypes.includes('all')
    || c.mode === 'sequential' || (c.mode === 'random' && (c.onlyUnseen || c.skipMastered))) {
    try {
      const banks = await app.ensureBanksLoaded(c.bankIds);
      if (!controls.isConnected || epoch !== launchEpoch || app.view !== 'home') return;
      total = candidates(banks, c, app.stats, app.cursors).length;
    } catch (error) {
      if (controls.isConnected && epoch === launchEpoch) {
        controls.append(muted(String(error)), button('重新载入', () => launchControls(app, entries, box, ++launchEpoch)));
      }
      return;
    }
  }
  const presets = total <= 10 ? [1, 5] : [10, 20, 30, 50];
  if (typeof c.tier === 'number' && c.tier < total && !presets.includes(c.tier)) {
    presets.push(c.tier);
    presets.sort((a, b) => a - b);
  }
  const tiers: SessionConfig['tier'][] = [...presets.filter(n => n < total), 'all'];
  if (!tiers.includes(c.tier)) c.tier = 'all';
  const draw = button(`▶ 开始${modeNames[c.mode]} →`, () => { void app.start({ ...app.config(), tier: c.tier }); }, 'primary launch', !total);
  const tierRow = el('div', 'row tiers');
  const renderTiers = () => tierRow.replaceChildren(...tiers.map(n => chip(n === 'all' ? '全部' : `${n} 题`, c.tier === n, () => {
    c.tier = p[field] = n;
    app.touchConfig();
    void app.savePrefs();
    renderTiers();
  })));
  renderTiers();
  const quick = row();
  function change() {
    app.touchConfig();
    void app.savePrefs();
    void launchControls(app, entries, box, ++launchEpoch);
  }
  if (isExam) quick.append(el('h3', '', '时长'), ...[30, 60, 90, 120].map(n =>
    chip(`${n} 分钟`, p.examDurationMinutes === n, () => { p.examDurationMinutes = n; change(); })));
  else if (c.mode === 'random') quick.append(
    toggle('仅抽未做新题', p.randomOnlyUnseen, v => { p.randomOnlyUnseen = v; change(); }),
    toggle('排除已做对/已掌握', p.randomSkipMastered, v => { p.randomSkipMastered = v; change(); }));
  else {
    quick.append(toggle('仅从未做题继续', p.sequentialOnlyUnseen, v => { p.sequentialOnlyUnseen = v; change(); }),
      toggle('跳过已掌握', p.sequentialSkipMastered, v => { p.sequentialSkipMastered = v; change(); }));
    if (entries.some(e => app.cursors[cursorKey(e.bankId, c)] > 0)) {
      quick.append(button('已记住进度 · 从头开始', () => app.clearSequentialCursors(), 'link'));
    }
  }
  controls.append(el('div', 'between', el('h3', '', '本轮题量'), muted(`可用 ${total} 题`)), tierRow, quick, draw);
}

let launchEpoch = 0;

function advancedFilters(app: AppState, scope: BankManifestEntry[], entries: BankManifestEntry[], launch: HTMLElement) {
  const p = app.prefs;
  const status = row();
  const body = el('div', 'advanced-filters-body stack');
  const details = el('details', 'advanced-filters',
    el('summary', '', el('strong', '', '按章节 / 考点 / 题库精细筛选'), status), body);
  const reset = () => {
    app.resetFilters(null);
    p.proofMode = 'no_proof';
    app.touchConfig();
    void app.savePrefs();
    app.refresh();
  };
  function summary() {
    const parts: string[] = [];
    if (entries.length !== scope.length) parts.push(`${entries.length} 题库`);
    if (!p.selectedScopedCats.includes('all')) parts.push(`${p.selectedScopedCats.length} 章节`);
    if (app.tags.length) parts.push(`${app.tags.length} 标签`);
    if (!p.selectedOriginTypes.includes('all')) parts.push(`${p.selectedOriginTypes.length} 原卷题型`);
    const mode = app.config().proofMode;
    if (mode !== 'no_proof' && entries.some(e => e.proofCount)) parts.push(proofModes.find(([id]) => id === mode)![1]);
    status.replaceChildren(muted(parts.length ? `已选 ${parts.join(' · ')}` : '全部章节 · 默认设置'));
    if (parts.length) status.append(button('重置', reset, 'link'));
  }
  function update() {
    app.touchConfig();
    void app.savePrefs();
    summary();
    void launchControls(app, entries, launch, ++launchEpoch);
  }
  function populate() {
    if (body.childElementCount) return;
    if (scope.length > 1 || app.currentSubject === ALL_SUBJECTS) {
      const choose = (ids: string[] | null) => {
        app.resetFilters(ids);
        app.touchConfig();
        void app.savePrefs();
        app.refresh();
      };
      body.append(el('div', 'between', el('h3', '', '题库'), button('全选', () => choose(null), 'link')));
      const groups = new Map<string, HTMLElement>();
      const ids = entries.map(e => e.bankId);
      for (const entry of scope) {
        const subject = subjectOfEntry(entry);
        if (!groups.has(subject)) groups.set(subject, el('div', 'subject', el('h3', '', subject)));
        const selected = ids.includes(entry.bankId);
        const bank = chip('', selected, () => choose(multi(ids, entry.bankId)));
        bank.disabled = selected && ids.length === 1 && app.currentSubject !== ALL_SUBJECTS;
        bank.classList.add('bank');
        bank.title = `${entry.description} · ${entry.fileName}`;
        bank.append(el('strong', '', `${selected ? '✓ ' : ''}${entry.title}`),
          muted(`${entry.totalCount} 题${entry.proofCount ? ` · 证明 ${entry.proofCount}` : ''}`));
        groups.get(subject)!.append(bank);
      }
      body.append(...groups.values());
    }
    const secondary = row();
    const save = () => { app.touchConfig(); void app.savePrefs(); };
    if (p.studyMode === 'random') secondary.append(toggle('智能加权', p.smartWeight, v => { p.smartWeight = v; save(); }));
    secondary.append(toggle('选项随机乱序', p.shuffleOptions, v => { p.shuffleOptions = v; save(); }));
    if (p.studyMode !== 'exam') secondary.append(toggle('答对自动下一题', p.autoNext, v => { p.autoNext = v; save(); }));
    body.append(filters(app, entries, update), secondary);
  }
  summary();
  details.open = advancedFiltersOpen;
  if (details.open) populate();
  details.ontoggle = () => {
    advancedFiltersOpen = details.open;
    if (details.open) populate();
  };
  return details;
}

export function homeView(app: AppState, root: HTMLElement) {
  const { prefs: p, savedSession: saved } = app;
  const current = app.currentSubject;
  const strip = row();
  for (const { name, label, reserved } of subjectChoices(app)) {
    const pill = chip(label + (reserved ? ' · 待导入' : ''), current === name, () => {
      if (current !== name) switchSubject(app, name);
    });
    pill.className = `subject-pill${current === name ? ' active' : ''}${reserved ? ' reserved' : ''}`;
    strip.append(pill);
  }
  root.append(el('div', 'between subject-strip', strip, button('+ 导入题库', () => dataModal(app), 'link')));
  if (saved) {
    const submitted = saved.submittedAt !== undefined;
    const recovery = el('section', 'between panel recovery', el('strong', '',
      `${submitted ? '已交卷 · 待自评结算' : '未完成'} · ${saved.title}　${saved.currentIndex + 1} / ${saved.items.length}`), row(
      button(submitted ? '放弃并结算' : '放弃进度', async () => {
        const text = submitted
          ? '尚未自评的证明题将按不会做计分并完成结算。此操作不可撤销。'
          : '仅清除未完成的会话，已结算记录会保留。';
        if (!await confirmDialog(submitted ? '放弃自评并结算？' : '放弃本轮？', text)) return;
        try { await app.forfeit(); }
        catch (error) { toast(String(error)); }
        app.refresh();
      }), button(submitted ? '继续自评 / 结算' : '继续答题', () => { void app.resume(); }, 'primary')));
    root.append(recovery);
  }
  const scope = app.subjectBankIds(current).map(id => app.entries.get(id)!);
  const entries = app.selectedIds.map(id => app.entries.get(id)!);
  const { done, total, studied, panel } = overview(app, scope, Date.now());
  const diagnostic = el('section', 'panel stack');
  const sidebar = el('aside', 'stack', panel, diagnostic);
  const setup = scope.length ? el('section', 'panel stack setup') : emptySubject(app);
  root.append(el('div', 'layout', setup, sidebar));
  void diagnostics(app, diagnostic, scope, studied).catch(error => {
    diagnostic.replaceChildren(el('h2', '', '薄弱点诊断'), muted(String(error)), button('重新载入', app.refresh));
  });
  if (!scope.length) return;
  const launch = el('div', 'launch-controls');
  const change = () => {
    app.touchConfig();
    void app.savePrefs();
    app.refresh();
  };
  setup.append(el('div', 'between', el('h1', '', current === ALL_SUBJECTS ? '全部学科' : current), muted(`已做 ${done} / ${total} 题`)));
  const modeRow = el('div', 'modes');
  for (const [id, icon, detail] of modes) {
    const mode = chip('', p.studyMode === id, () => { p.studyMode = id; change(); });
    mode.append(el('span', 'mode-icon', icon), el('strong', '', modeNames[id]), muted(detail));
    modeRow.append(mode);
  }
  setup.append(modeRow, launch, advancedFilters(app, scope, entries, launch));
  void launchControls(app, entries, launch, ++launchEpoch);
}
