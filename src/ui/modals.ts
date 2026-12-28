import { disambiguateDuplicateBanks, inspectBankQuality, normalizeAndValidateBank } from '../domain/bank-normalizer';
import { parseBankJsonSafely } from '../domain/json-repair';
import { safeImageSrc } from '../renderer/math-engine';
import type { Bank, PrintTemplate, RestoreMode, StorageHealth } from '../types';
import type { AppState } from './state';
import { button, el, muted, row } from './dom';
import { flushNoteDrafts } from './question';

function modal(title: string, style = '') {
  const dialog = el('dialog', style);
  dialog.setAttribute('aria-label', title);
  dialog.append(el('div', 'between', el('h2', '', title), button('关闭', () => dialog.close(), 'link')));
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  return dialog;
}

export function confirmDialog(title: string, text: string) {
  const dialog = modal(title);
  dialog.append(el('p', '', text), row(button('取消', () => dialog.close()), button('确认', () => dialog.close('yes'), 'primary')));
  // ES2020 browsers do not provide Promise.withResolvers.
  return new Promise<boolean>(resolve => {
    dialog.onclose = () => resolve(dialog.returnValue === 'yes');
    dialog.showModal();
  });
}

function restoreDialog(fileName: string) {
  const dialog = modal('恢复学习备份？');
  let mode: RestoreMode = 'replace';
  const choose = el('select');
  choose.setAttribute('aria-label', '恢复方式');
  choose.add(new Option('覆盖恢复 (Replace)', 'replace'), new Option('智能合并 (Merge)', 'merge'));
  const detail = el('p', 'muted');
  const confirm = button('覆盖恢复', () => dialog.close('yes'), 'primary');
  const sync = () => {
    confirm.textContent = mode === 'replace' ? '覆盖恢复' : '智能合并';
    detail.textContent = mode === 'replace'
      ? '将覆盖本地记录、偏好及备份中的导入题库、流水与进度，并清除未完成会话。'
      : '将合并学习记录、笔记、作答流水、顺序进度与导入题库；保留本地偏好和未完成会话，冲突的笔记会拼接保留。';
  };
  choose.onchange = () => { mode = choose.value === 'merge' ? 'merge' : 'replace'; sync(); };
  sync();
  dialog.append(el('p', '', `备份文件：${fileName}`), choose, detail,
    row(button('取消', () => dialog.close()), confirm));
  return new Promise<RestoreMode | null>(resolve => {
    dialog.onclose = () => resolve(dialog.returnValue === 'yes' ? mode : null);
    dialog.showModal();
  });
}

export function lightbox(src: string, index: number) {
  const safe = safeImageSrc(src);
  if (!safe) return;
  const dialog = modal(`配图 ${index + 1}`, 'lightbox');
  const img = el('img');
  img.alt = `配图 ${index + 1}`;
  img.src = safe;
  const zoom = el('button', 'zoom', img);
  zoom.type = 'button';
  zoom.setAttribute('aria-label', `切换配图 ${index + 1} 实际大小`);
  zoom.setAttribute('aria-pressed', 'false');
  zoom.onclick = () => {
    const actual = img.classList.toggle('actual-size');
    zoom.setAttribute('aria-pressed', String(actual));
  };
  dialog.append(zoom);
  dialog.showModal();
}

export function printModal(print: (template: PrintTemplate) => Promise<void>) {
  const dialog = modal('选择打印模板');
  const templates: [PrintTemplate, string][] = [
    ['questions_only', '纯试卷 · 仅题目与答题横线'],
    ['with_explanations', '学习版 · 逐题答案、解析与笔记'],
    ['answer_key_end', '卷末答案 · 题目在前，答案与解析另起一页'],
  ];
  for (const [id, title] of templates) {
    const option = button(title, () => { dialog.close(); void print(id); });
    option.value = id;
    dialog.append(option);
  }
  dialog.showModal();
}

function download(name: string, content: string) {
  const link = el('a');
  const type = name.endsWith('.js') ? 'text/javascript' : 'application/json';
  link.href = URL.createObjectURL(new Blob([content], { type }));
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export async function downloadBackup(app: AppState) {
  flushNoteDrafts(app);
  const backup = await app.exportBackup();
  download('pocket-quiz-backup.json', JSON.stringify(backup));
  return backup;
}

async function exportBanks(app: AppState, manifest: boolean) {
  const allEntries = [...app.entries.values()];
  const entries = manifest ? allEntries.filter(entry => entry.source !== 'local') : allEntries;
  const embedded = manifest ? entries.filter(e => !e.chunkFile) : entries;
  const banks = await app.ensureBanksLoaded(embedded.map(e => e.bankId));
  const catalog = banks.map(b => ({ fileName: b.fileName, bank: { ...((b.rawObject ?? b) as object), bankId: b.bankId, title: b.title } }));
  // Browser imports have no on-disk chunk. Embed just those banks alongside the lightweight index.
  const lines: string[] = [];
  if (manifest) lines.push(`window.__PORTABLE_QUIZ_MANIFEST__ = ${JSON.stringify({ version: 2, generatedAt: new Date().toISOString(), banks: entries })};`);
  if (!manifest || catalog.length) lines.push(`window.__PORTABLE_QUIZ_CATALOG__ = ${JSON.stringify(catalog)};`);
  download(manifest ? '_manifest.js' : '_catalog.js', lines.join('\n').replace(/</g, '\\u003c'));
}

function report(bank: Bank) {
  const result = inspectBankQuality(bank);
  const node = el('section', 'report', el('h3', '', bank.title),
    muted(`${result.totalQuestions} 题 · 选择 ${result.choiceCount} · 证明 ${result.proofCount} · 警告 ${result.warnings.length} · issues ${result.issuesCount}`));
  const list = el('ul');
  for (const warning of result.warnings) list.append(el('li', '', `${warning.code} · ${warning.message}`));
  const raw = bank.rawObject as { issues?: unknown[] };
  for (const [i, issue] of bank.issues.entries()) {
    const text = issue.message || JSON.stringify(raw?.issues?.[i] ?? issue);
    list.append(el('li', '', `issues · ${issue.questionId ?? ''} ${issue.code} · ${text}`));
  }
  if (list.childElementCount) node.append(list);
  return node;
}

const backendNames = { indexeddb: 'IndexedDB', localstorage: 'localStorage', memory: '仅内存', 'local-file': '本地硬盘 JSON' };
const protocolNames = { file: '本地文件 (file://)', http: 'HTTP', https: 'HTTPS', other: '未知' };
const statusNames = { persistent: '正常持久化', degraded: '已降级', corrupt: '存档损坏（只读保护）' };

function savedTime(timestamp: number) {
  return timestamp ? new Date(timestamp).toLocaleString() : '尚未保存';
}

export function dataModal(app: AppState) {
  flushNoteDrafts(app);
  const dialog = modal('题库与存档', 'data-modal');
  const error = el('div', 'danger');
  error.setAttribute('role', 'alert');
  const inspection = el('div', 'stack');
  const healthBox = el('div', 'storage-health');
  let requestGeneration = 0;
  let mutationTail: Promise<void> = Promise.resolve();

  async function run(action: () => Promise<void>, token = requestGeneration) {
    error.textContent = '';
    try { await action(); }
    catch (e) {
      if (!dialog.open || token !== requestGeneration) return;
      error.textContent = String(e);
      error.scrollIntoView({ block: 'nearest' });
    }
  }
  function exclusive(token: number, action: () => Promise<void>) {
    const next = mutationTail.then(async () => {
      if (!dialog.open || token !== requestGeneration) return;
      await action();
    });
    mutationTail = next.then(() => undefined, () => undefined);
    return next;
  }

  function renderHealth(health: Readonly<StorageHealth>) {
    const persistence = health.backend === 'local-file'
      ? `数据文件：${app.storage.localDataFile ?? 'data/progress.json'}（本地硬盘 JSON，已忽略 Git）`
      : `持久性：${health.persisted === true ? '浏览器已授予持久存储' : health.persisted === false ? '浏览器可能在空间不足时清理' : '由浏览器管理'}`;
    const details = el('div', 'stack',
      el('strong', '', `存储状态：${statusNames[health.status]}`),
      muted(`后端：${backendNames[health.backend]} · 环境：${protocolNames[health.protocol]}`),
      muted(`${persistence} · 最近成功保存：${savedTime(health.lastSavedAt)}`),
      muted(`最近导出备份：${savedTime(health.lastBackupAt)}`));
    if (health.lastError) details.append(el('span', 'danger', `最近错误：${health.lastError}`));
    if (health.backend === 'local-file' && health.status === 'degraded') {
      const actions: HTMLElement[] = [];
      if (health.localErrorReason === 'revision_conflict') {
        actions.push(button('刷新加载硬盘最新进度', () => { globalThis.location?.reload(); }, 'primary'));
      } else if (health.localErrorReason === 'disconnected') {
        actions.push(button('重试连接', () => run(() => app.retryLocalStorage().then(() => undefined))));
      }
      actions.push(button('紧急导出备份', () => run(() => downloadBackup(app).then(() => undefined)), 'primary'));
      details.append(row(...actions));
    } else if (health.status !== 'persistent' || health.backend === 'memory') {
      details.append(row(button('紧急导出备份', () => run(() => downloadBackup(app).then(() => undefined)), 'primary')));
    }
    healthBox.replaceChildren(details);
  }
  const unsubscribe = app.storage.onHealthChange(renderHealth);

  dialog.addEventListener('close', () => {
    requestGeneration++;
    unsubscribe();
  }, { once: true });

  const inspect = (files: FileList) => {
    const token = ++requestGeneration;
    return run(async () => {
      if (!dialog.open || token !== requestGeneration) return;
      inspection.replaceChildren();
      const banks: Bank[] = [];
      for (const file of Array.from(files)) {
        const text = await file.text();
        if (!dialog.open || token !== requestGeneration) return;
        const raw = parseBankJsonSafely(text);
        const bank = normalizeAndValidateBank(raw, file.name, 'import');
        if (!bank.questions.length) throw new Error(`${file.name} 没有可练习题目。`);
        banks.push(bank);
      }
      const used = new Set(app.entries.keys());
      for (const bank of disambiguateDuplicateBanks(banks)) {
        const rawId = bank.bankId.startsWith('import:') ? bank.bankId.slice(7) : bank.bankId;
        const base = `import:${rawId}`;
        let id = base;
        for (let i = 2; used.has(id); i++) id = `${base}-${i}`;
        if (id !== base) {
          bank.title = `${bank.baseTitle || bank.title} (${id})`;
        }
        bank.bankId = id;
        bank.source = 'import';
        for (const q of bank.questions) { q.bankId = id; q.bankTitle = bank.title; }
        used.add(id);
      }
      if (!dialog.open || token !== requestGeneration) return;
      const commit = button('确认导入', () => {
        void run(() => exclusive(token, async () => {
          commit.disabled = true;
          try {
            await app.addBanks(banks);
            if (dialog.open) dialog.close();
          } finally { commit.disabled = false; }
        }), token);
      }, 'primary');
      inspection.replaceChildren(el('h2', '', '题库质检报告'), ...banks.map(report), commit);
    }, token);
  };
  const input = el('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.multiple = true;
  input.onchange = () => { if (input.files?.length) void inspect(input.files); };
  const drop = el('label', 'dropzone', '导入新题库 JSON · 拖到这里或选择文件', input);
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = e => {
    e.preventDefault();
    drop.classList.remove('over');
    if (e.dataTransfer?.files.length) void inspect(e.dataTransfer.files);
  };
  const backup = el('input');
  backup.type = 'file';
  backup.accept = input.accept;
  backup.onchange = () => {
    const token = ++requestGeneration;
    const file = backup.files?.[0];
    backup.value = '';
    if (!file) return;
    void run(async () => {
      const text = await file.text();
      if (!dialog.open || token !== requestGeneration) return;
      let data: unknown;
      try { data = JSON.parse(text); }
      catch { throw new Error(`${file.name} 不是有效的 JSON 备份文件。`); }
      if (!dialog.open || token !== requestGeneration) return;
      const mode = await restoreDialog(file.name);
      if (!mode || !dialog.open || token !== requestGeneration) return;
      await exclusive(token, async () => {
        await app.restore(data, mode);
        if (dialog.open) dialog.close();
      });
    }, token);
  };
  dialog.append(drop, error, inspection,
    el('h3', '', '题库分发'), muted('清单需与原有分片一起分发，网页导入的题库会嵌入清单。旧版目录包含全部题目。'),
    row(button('导出 _manifest.js', () => run(() => exportBanks(app, true))),
      button('导出 _catalog.js', () => run(() => exportBanks(app, false)))),
    el('h3', 'divider', '学习存档'), healthBox,
    muted('备份含记录、偏好、流水、顺序进度、未完成会话、导入题库及题库依赖。'),
    row(button('导出完整备份', () => run(() => downloadBackup(app).then(() => undefined)), 'primary'),
      button('重置学习记录', () => {
        const token = requestGeneration;
        void run(async () => {
          if (!await confirmDialog('重置全部学习记录？', '将删除错题、笔记、作答记录、顺序游标与未完成会话。保留题库和偏好。此操作不可撤销。')) return;
          if (!dialog.open || token !== requestGeneration) return;
          await exclusive(token, () => app.resetStats());
          if (dialog.open) dialog.close();
        }, token);
      }, 'danger')), el('label', 'row', '恢复备份', backup));
  dialog.showModal();
}
