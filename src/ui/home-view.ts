import { computeChapterMastery, computeLast14DaysActivity, computeStudyStreak, computeTodayStats, computeWeakestTags } from '../domain/analytics';
import { getMasteryStatus, isDueForReview } from '../domain/spaced-repetition';
import { makeQuestionKey, parseQuestionKey } from '../types';
import type { BankManifestEntry, Question, SessionConfig } from '../types';
import { isOrphanKey } from './state';
import type { AppState } from './state';
import { button, chip, el, muted, percent, progress, row, search, toggle } from './dom';
import { candidates, cursorKey, keyOf, modeNames } from './round';
import { confirmDialog, dataModal } from './modals';
import { toast } from './toast';

const modes = [
  ['random', '🎲', '智能加权，及时反馈'], ['sequential', '📖', '按原卷顺序接着练'], ['exam', '📝', '限时作答，交卷评分'],
] as const;
const proofModes = [['no_proof', '不含证明题'], ['only_proof', '专练证明题'], ['mixed', '全题型混合']] as const;

function activity(app: AppState, now: number) {
  const { prefs, log } = app;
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
      goal.closest('section')!.replaceWith(activity(app, now));
    } else goal.value = String(prefs.dailyGoal);
  };
  const ring = el('div', 'ring', el('strong', '', `${today.goalPercent}%`));
  ring.style.setProperty('--filled', `${today.goalPercent}%`);
  const viewToday = button('查看今日题目 →', () => app.openBrowse('today'), 'link', !today.count);
  return el('section', 'panel activity-panel',
    el('div', 'between', el('h2', '', '今日学习'), el('span', 'pill', `连续 ${computeStudyStreak(log, now)} 天`)),
    row(ring, el('div', 'goal', row(el('strong', '', String(today.count)), muted('/'), goal, muted('题')),
      muted(`${today.goalReached ? '目标已达成' : '每日目标'} · 正确率 ${today.count ? percent(today.accuracy) : '—'}`))),
    el('div', 'between', el('h3', '', '近 14 天练习量'), viewToday), bars);
}

function overview(app: AppState, entries: BankManifestEntry[], now: number) {
  const selected = new Set(entries.map(e => e.bankId));
  const total = entries.reduce((n, e) => n + e.totalCount, 0);
  const values = { unseen: total, learning: 0, mastered: 0, shaky: 0, wrongbook: 0 };
  const labels = { unseen: '未做', learning: '学习中', mastered: '已掌握', shaky: '易错', wrongbook: '错题本' };
  let due = 0;
  let done = 0;
  let favorites = 0;
  const dueBanks = new Set<string>();
  for (const [key, rec] of Object.entries(app.stats)) {
    if (isOrphanKey(key)) continue;
    if (rec.isFavorite) favorites++;
    const id = parseQuestionKey(key)?.bankId;
    if (!id || !selected.has(id)) continue;
    if (rec.attempts > 0) done++;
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
  return el('section', 'panel', el('div', 'between', el('h2', '', '掌握概览'),
    muted(`已做 ${done} / ${total} 题（${total ? percent(done / total) : '0%'}）`)),
    bar, legend, el('div', 'between due', el('strong', '', `今日待复习 · ${due} 题`), review),
    el('div', 'between due favorite', el('strong', '', `⭐ 收藏夹 · ${favorites} 题`),
      button('查看收藏 →', () => app.openBrowse('favorite'), '', !favorites)));
}

async function diagnostics(app: AppState, node: HTMLElement, entries: BankManifestEntry[]) {
  const studied = new Set(Object.keys(app.stats).filter(key => !isOrphanKey(key)).map(k => parseQuestionKey(k)?.bankId));
  const ids = entries.map(e => e.bankId);
  const banks = await app.ensureBanksLoaded(ids.filter(id => studied.has(id) || app.banks.has(id)));
  if (!node.isConnected) return;
  const questions = banks.flatMap(b => b.questions);
  const chapters = computeChapterMastery(questions, app.stats);
  const tags = computeWeakestTags(questions, app.stats).slice(0, 6);
  const list = el('div', 'diagnostics');
  const target = (name: string, bankIds: string[], match: (q: Question) => boolean) => button('🎯 专项突破', async () => {
    const loaded = await app.ensureBanksLoaded(bankIds);
    if (node.isConnected && app.view === 'home') await app.drill(loaded.flatMap(b => b.questions.filter(match)), name, 'random', app.prefs.selectedTier);
  }, 'link');
  const chapter = (bankId: string, name: string, total: number, attempted = 0, accuracy = 0, mastery = 0) => {
    const label = ids.length > 1 ? `${app.entries.get(bankId)!.title} · ${name}` : name;
    list.append(el('div', 'weak', el('strong', '', label), progress(mastery), el('div', 'between',
      muted(`${attempted} / ${total} 题 · ${attempted ? `正确率 ${percent(accuracy)} · 掌握 ${percent(mastery)}` : '未练习'}`),
      target(label, [bankId], q => q.category === name))));
  };
  for (const c of chapters) chapter(c.bankId, c.category, c.total, c.attempted, c.accuracy, c.mastery);
  for (const entry of entries) {
    if (!banks.some(b => b.bankId === entry.bankId)) for (const cat of entry.categories) chapter(entry.bankId, cat.name, cat.count);
  }
  const tagList = el('div', 'diagnostics');
  for (const t of tags) tagList.append(el('div', 'weak', el('strong', '', t.tag), progress(t.accuracy),
    el('div', 'between', muted(`${t.attempts} 次 · 错误率 ${percent(t.errorRate)}`), target(t.tag, ids, q => q.tags.includes(t.tag)))));
  node.replaceChildren(el('h2', '', '薄弱点诊断'), el('h3', '', '易错考点'),
    tags.length ? tagList : muted('作答后按错误率排列考点。'), el('h3', '', '章节掌握度'), list);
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
    const origins = [...new Set(entries.flatMap(e => e.originTypes.map(o => o.name)))].filter(o =>
      p.proofMode === 'mixed' || (p.proofMode === 'only_proof') === (o === '证明题'));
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
    const section = el('div', 'stack', el('div', 'filter-group', el('h3', '', '题型范围'), proof),
      group('章节', categories, 'selectedScopedCats'));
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
  const tiers: SessionConfig['tier'][] = [...[1, 5, 10, 20, 30, 50, 100].filter(n => n < total), 'all'];
  if (!tiers.includes(c.tier)) c.tier = 'all';
  const draw = button(`开始${modeNames[c.mode]} →`, () => { void app.start({ ...app.config(), tier: c.tier }); }, 'primary launch', !total);
  const tierRow = row();
  const renderTiers = () => tierRow.replaceChildren(...tiers.map(n => chip(n === 'all' ? '全部' : `${n} 题`, c.tier === n, () => {
    c.tier = p[field] = n;
    app.touchConfig();
    void app.savePrefs();
    renderTiers();
  })));
  renderTiers();
  const toggles = row();
  if (c.mode === 'random') toggles.append(toggle('智能加权', p.smartWeight, v => { p.smartWeight = v; app.touchConfig(); void app.savePrefs(); }));
  toggles.append(toggle('选项随机乱序', p.shuffleOptions, v => { p.shuffleOptions = v; app.touchConfig(); void app.savePrefs(); }));
  if (!isExam) toggles.append(toggle('答对自动下一题', p.autoNext, v => { p.autoNext = v; app.touchConfig(); void app.savePrefs(); }));
  controls.append(el('div', 'between', el('h3', '', '本轮题量'), muted(`可用 ${total} 题`)), tierRow, toggles, draw);
}

let launchEpoch = 0;

export function homeView(app: AppState, root: HTMLElement) {
  const { prefs: p, savedSession: saved } = app;
  const now = Date.now();
  const entries = app.selectedIds.map(id => app.entries.get(id)!);
  const epoch = ++launchEpoch;
  root.append(el('div', 'between', el('h1', '', '学习工作台'), muted(`${app.entries.size} 套题库 · 本地学习`)));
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
  const launch = el('div', 'launch-controls');
  const resetSlot = row();
  function syncReset() {
    resetSlot.replaceChildren();
    if (p.studyMode !== 'sequential') return;
    const keys = entries.map(e => cursorKey(e.bankId, app.config()));
    if (keys.some(k => app.cursors[k] > 0)) {
      resetSlot.append(button('已记住进度 · 从头开始', () => app.clearSequentialCursors(), 'link'));
    }
  }
  const update = () => {
    app.touchConfig();
    syncReset();
    void app.savePrefs();
    void launchControls(app, entries, launch, launchEpoch);
  };
  const change = () => {
    app.touchConfig();
    void app.savePrefs();
    app.refresh();
  };
  const setup = el('section', 'panel stack setup', el('h2', '', '学习模式'));
  const modeRow = el('div', 'modes');
  for (const [id, icon, detail] of modes) {
    const mode = chip('', p.studyMode === id, () => { p.studyMode = id; change(); });
    mode.append(el('strong', '', `${icon} ${modeNames[id]}`), muted(detail));
    modeRow.append(mode);
  }
  setup.append(modeRow);
  if (p.studyMode === 'exam') setup.append(row(el('h3', '', '时长'), ...[30, 60, 90, 120].map(n =>
    chip(`${n} 分钟`, p.examDurationMinutes === n, () => { p.examDurationMinutes = n; change(); }))));
  if (p.studyMode === 'random') {
    setup.append(row(
      toggle('仅抽未做新题', p.randomOnlyUnseen, v => { p.randomOnlyUnseen = v; change(); }),
      toggle('排除已做对/已掌握', p.randomSkipMastered, v => { p.randomSkipMastered = v; change(); }),
    ));
  }
  if (p.studyMode === 'sequential') {
    const opts = row(toggle('仅从未做题继续', p.sequentialOnlyUnseen, v => { p.sequentialOnlyUnseen = v; change(); }),
      toggle('跳过已掌握', p.sequentialSkipMastered, v => { p.sequentialSkipMastered = v; change(); }));
    opts.append(resetSlot);
    setup.append(opts);
  }
  setup.append(el('div', 'between divider', el('h2', '', '练习范围'), row(
    button('全选', () => { app.resetFilters(null); app.touchConfig(); syncReset(); change(); }, 'link'),
    button('导入题库', () => dataModal(app), 'link'))));
  const subjects = new Map<string, HTMLElement>();
  for (const entry of app.entries.values()) {
    const subject = entry.subject || entry.fileName.split('/').slice(0, -1)[0] || '其他';
    if (!subjects.has(subject)) subjects.set(subject, el('div', 'subject', el('h3', '', subject)));
    const selected = app.selectedIds.includes(entry.bankId);
    const bank = chip('', selected, () => { app.resetFilters(multi(app.selectedIds, entry.bankId)); change(); });
    bank.classList.add('bank');
    bank.title = `${entry.description} · ${entry.fileName}`;
    bank.append(el('strong', '', `${selected ? '✓ ' : ''}${entry.title}`), muted(`${entry.totalCount} 题 · 证明 ${entry.proofCount}`));
    subjects.get(subject)!.append(bank);
  }
  if (!entries.length) setup.append(muted('请选择题库，或导入 JSON 题库文件。'));
  setup.append(...subjects.values(), filters(app, entries, update), launch);
  const diagnostic = el('section', 'panel stack');
  const sidebar = el('aside', 'stack', activity(app, now), overview(app, entries, now), diagnostic);
  root.append(el('div', 'layout', setup, sidebar));
  syncReset();
  void launchControls(app, entries, launch, epoch);
  void diagnostics(app, diagnostic, entries).catch(error => {
    diagnostic.replaceChildren(el('h2', '', '薄弱点诊断'), muted(String(error)), button('重新载入', app.refresh));
  });
}
