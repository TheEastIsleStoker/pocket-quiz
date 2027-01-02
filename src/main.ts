import { AppState, isOrphanKey } from './ui/state';
import { parseQuestionKey } from './types';
import { subjectChoices, switchSubject } from './ui/subjects';
import { homeView } from './ui/home-view';
import { quizView } from './ui/quiz-view';
import { summaryView } from './ui/summary-view';
import { browseView } from './ui/browse-view';
import { wrongbookView } from './ui/wrongbook-view';
import { flushNoteDrafts } from './ui/question';
import { dataModal, downloadBackup } from './ui/modals';
import { button, el } from './ui/dom';
import { toast } from './ui/toast';
import { LOCAL_FILE_MESSAGES, takeUrlLocalToken } from './storage/local-server-backend';

// 在任何异步操作或脚本加载前同步移除地址栏中的 pq_token，候选 token 仅保存在内存中。
const initialUrlToken = takeUrlLocalToken();
const root = document.getElementById('app')!;
const brand = document.querySelector<HTMLButtonElement>('#brand')!;
const subject = document.querySelector<HTMLSelectElement>('#header-subject')!;
const data = document.querySelector<HTMLButtonElement>('#data')!;
const font = document.querySelector<HTMLButtonElement>('#font')!;
const theme = document.querySelector<HTMLButtonElement>('#theme')!;
const nav = document.querySelectorAll<HTMLButtonElement>('header nav button');
const warning = document.getElementById('warning')!;
const header = document.querySelector('header')!;
const app = new AppState(render, updateHeader, { urlToken: initialUrlToken });
let screen: AbortController | undefined;

const backendLabels = { indexeddb: 'IndexedDB', localstorage: 'localStorage', memory: '仅内存', 'local-file': '本地硬盘 JSON' };
const protocolLabels = { file: '本地文件 (file://)', http: 'HTTP', https: 'HTTPS', other: '未知环境' };
const statusLabels = { persistent: '正常', degraded: '已降级，写入可能失败', corrupt: '存档损坏（只读保护）' };

function timeLabel(timestamp: number) {
  return timestamp ? new Date(timestamp).toLocaleTimeString() : '尚未保存';
}

function updateWarning() {
  const health = app.storage.health;
  const degraded = health.status !== 'persistent' || health.backend === 'memory';
  const file = health.protocol === 'file';
  warning.hidden = !degraded && !file;
  if (warning.hidden) { warning.replaceChildren(); return; }
  if (health.backend === 'local-file') {
    const corrupt = health.status === 'corrupt';
    const reason = health.localErrorReason;
    const text = corrupt
      ? LOCAL_FILE_MESSAGES.corrupt
      : health.lastError?.trim() || LOCAL_FILE_MESSAGES.disconnected;
    const exportButton = button(corrupt ? '导出备份' : '紧急导出备份', () => {
      void downloadBackup(app).then(() => toast('备份已导出'), error => toast(String(error)));
    }, corrupt ? 'primary' : 'danger');
    if (corrupt) {
      warning.replaceChildren(el('span', '', `本地硬盘存储警告：${text}`), exportButton);
      return;
    }
    if (reason === 'revision_conflict') {
      const reloadButton = button('刷新加载硬盘最新进度', () => { globalThis.location?.reload(); }, 'primary');
      warning.replaceChildren(el('span', '', `本地硬盘存储警告：${text}`), reloadButton, exportButton);
      return;
    }
    if (reason === 'unauthorized') {
      warning.replaceChildren(el('span', '', `本地硬盘存储警告：${text}`), exportButton);
      return;
    }
    if (reason === 'disconnected') {
      const retryButton = button('重试连接', () => { void app.retryLocalStorage(); });
      warning.replaceChildren(el('span', '', `本地硬盘存储警告：${text}`), retryButton, exportButton);
      return;
    }
    warning.replaceChildren(el('span', '', `本地硬盘存储警告：${text}`), exportButton);
    return;
  }
  const text = degraded
    ? `存储警告：${statusLabels[health.status]} · 后端：${backendLabels[health.backend]} · 环境：${protocolLabels[health.protocol]} · 最近成功保存：${timeLabel(health.lastSavedAt)}。未保存的进度仍在本页内存中，请先导出备份。`
    : `本地文件模式：记录由浏览器管理，不保证移动到其他目录、浏览器或清理站点数据后仍保留。后端：${backendLabels[health.backend]} · 最近成功保存：${timeLabel(health.lastSavedAt)} · 建议定期导出备份。`;
  const exportButton = button(degraded ? '紧急导出备份' : '导出备份', () => {
    void downloadBackup(app).then(() => toast('备份已导出'), error => toast(String(error)));
  }, degraded ? 'danger' : 'link');
  warning.replaceChildren(el('span', '', text), exportButton);
}

function updateHeader() {
  const { prefs, view, session } = app;
  document.documentElement.dataset.theme = prefs.theme;
  document.documentElement.dataset.font = prefs.fontSize;
  theme.textContent = { light: '亮色', warm: '暖纸', dark: '夜间' }[prefs.theme];
  font.textContent = `字号 · ${{ sm: '小', md: '标准', lg: '大' }[prefs.fontSize]}`;
  updateWarning();
  const sessionView = view === 'quiz' || view === 'review' || view === 'summary';
  const scope = new Set(sessionView && session ? session.config.bankIds : app.subjectBankIds());
  let wrong = 0;
  for (const key in app.stats) {
    if (app.stats[key].inWrongBook && scope.has(parseQuestionKey(key)?.bankId ?? '') && !isOrphanKey(key)) wrong++;
  }
  document.getElementById('wrong-count')!.textContent = String(wrong);
  const exam = view === 'quiz' && session?.mode === 'exam';
  brand.disabled = data.disabled = exam;
  subject.hidden = !(view === 'browse' || view === 'wrongbook');
  subject.disabled = subject.hidden;
  for (const link of nav) {
    const active = link.id === view || (link.id === 'quiz' && (view === 'summary' || view === 'review'));
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
    if (link.id === 'quiz') {
      link.hidden = !session && !app.savedSession;
      link.textContent = session?.finished ? '本轮报告' : view === 'quiz' ? '正在答题' : app.savedSession?.submittedAt !== undefined ? '继续自评' : '继续本轮';
    }
    link.disabled = exam || active && view !== 'review';
  }
}

function render() {
  flushNoteDrafts(app);
  screen?.abort();
  screen = new AbortController();
  const { signal } = screen;
  updateHeader();
  if (!subject.hidden) {
    subject.replaceChildren(...subjectChoices(app).map(({ name, label, reserved }) =>
      new Option(label + (reserved ? ' (待导入)' : ''), name)));
    subject.value = app.currentSubject;
  }
  root.replaceChildren();
  root.dataset.view = app.view;
  switch (app.view) {
    case 'home': return homeView(app, root);
    case 'summary': return summaryView(app, root);
    case 'quiz': case 'review': return quizView(app, root, signal);
    case 'wrongbook': case 'browse': {
      const pending = el('p', 'muted', '正在载入题目…');
      root.append(pending);
      const view = app.view === 'browse' ? browseView : wrongbookView;
      void view(app, root, signal).then(() => pending.remove(), error => {
        if (!signal.aborted) root.replaceChildren(el('p', 'danger', String(error)), button('重新载入', render));
      });
    }
  }
}

function saveRaw(data: unknown) {
  const link = el('a');
  link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  link.download = 'pocket-quiz-raw-storage.json';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

window.addEventListener('unhandledrejection', event => toast(String(event.reason)));
window.addEventListener('pagehide', () => {
  flushNoteDrafts(app);
  if (!header.inert) void app.saveSession();
});
app.storage.onHealthChange(() => { if (!header.inert) updateHeader(); });
header.inert = true;
void app.init().then(() => {
  header.inert = false;
  brand.onclick = () => app.go('home');
  subject.onchange = () => switchSubject(app, subject.value);
  for (const view of ['home', 'browse', 'wrongbook'] as const) document.getElementById(view)!.onclick = () => app.go(view);
  document.getElementById('quiz')!.onclick = () => app.session?.finished ? app.go('summary') : void app.resume();
  data.onclick = () => dataModal(app);
  theme.onclick = () => {
    app.prefs.theme = ({ light: 'warm', warm: 'dark', dark: 'light' } as const)[app.prefs.theme];
    void app.savePrefs();
  };
  font.onclick = () => {
    app.prefs.fontSize = ({ sm: 'md', md: 'lg', lg: 'sm' } as const)[app.prefs.fontSize];
    void app.savePrefs();
  };
  updateHeader();
}, error => {
  header.inert = false;
  updateHeader();
  root.replaceChildren(el('p', 'danger', `题库打开失败：${error}`));
  if (app.storage.health.status === 'corrupt') {
    root.append(button('导出原始存档以便检查或恢复', async () => {
      try { saveRaw(await app.exportRawArchive()); }
      catch (reason) { toast(String(reason)); }
    }, 'primary'));
  }
});
