#!/usr/bin/env node
/**
 * Pocket Quiz V2.0 — 题库构建管线（唯一真源）
 *
 * node scripts/build-banks.mjs [--official | --local | --all] [--also-catalog] [--strict]
 * 直接运行默认 --all；npm 发布仅构建官方题库，双击刷新仅构建个人题库。
 * 两个来源独立分配 ID、清单和分片。所有输入校验通过后才允许写文件。
 *   --also-catalog  额外生成旧版 banks/_catalog.js（兼容 v1 单文件分发）
 *   --strict        题级校验错误（题干为空 / 选项不足 / 答案非法 / 题号重复）视为致命错误
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const banksDir = path.join(rootDir, 'banks');

const args = new Set(process.argv.slice(2));
const ALSO_CATALOG = args.has('--also-catalog');
const STRICT = args.has('--strict');
const modes = ['--official', '--local', '--all'].filter(mode => args.has(mode));
const mode = modes[0] ?? '--all';
if (modes.length > 1 || [...args].some(arg => ![...modes, '--strict', '--also-catalog'].includes(arg))
    || (mode === '--local' && ALSO_CATALOG)) {
  console.error('用法：build-banks.mjs [--official | --local | --all] [--strict] [--also-catalog（仅官方）]');
  process.exit(1);
}

/* ------------------------------------------------------------------ *
 * 1. 与 assets/app.js 完全一致的 FNV-1a 32 位短哈希（base36）
 * ------------------------------------------------------------------ */
function shortHash(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/* ------------------------------------------------------------------ *
 * 2. LaTeX 反斜杠修复
 *    JSON 合法转义只有 \" \\ \/ \b \f \n \r \t \uXXXX。
 *    未转义的 \frac \beta \times \to \tan \right \neq \nabla \big …
 *    会被 JSON.parse 静默吃成控制字符（\f \b \t \n \r），因此必须字符级修复。
 * ------------------------------------------------------------------ */
// 仅需覆盖以 b / f / n / r / t 开头的命令（其余非法转义在解析阶段必然报错，走默认分支）
const LATEX_AMBIGUOUS_COMMANDS = [
  'frac', 'tfrac', 'forall', 'fbox',
  'beta', 'binom', 'begin', 'bar', 'bmod', 'big', 'Big', 'bigg', 'Bigg',
  'bigl', 'bigr', 'biggl', 'biggr', 'bold', 'boldsymbol', 'boxed', 'bmatrix', 'bm', 'bot',
  'neq', 'ne', 'nabla', 'notin', 'nu', 'neg', 'nexists', 'nsubseteq', 'nsupseteq',
  'nleq', 'ngeq', 'nmid', 'nparallel', 'nsim', 'ncong', 'not', 'nolimits', 'nolinebreak',
  'right', 'rho', 'rightarrow', 'Rightarrow', 'rightleftharpoons', 'rangle', 'rceil', 'rfloor',
  'times', 'to', 'tan', 'tanh', 'text', 'textrm', 'textbf', 'textit', 'textnormal',
  'textsf', 'texttt', 'theta', 'tau', 'triangle', 'therefore', 'top', 'tilde', 'tbinom', 'tiny'
];
const LATEX_AMBIGUOUS_RE = new RegExp('^(?:' + LATEX_AMBIGUOUS_COMMANDS.join('|') + ')(?![a-zA-Z])');
const MAX_CMD_LEN = 24;

// 解析成功后仍需回炉的信号：控制字符本身，或换行后紧跟被吃掉的 \n?? 命令残骸
const CONTROL_DEFECT_RE = /[\x08\x09\x0c\x0d]/;
const NEWLINE_RESIDUE_RE = /\n(?:eq|abla|otin|exists|subseteq|supseteq|leq|geq|mid|parallel|sim|cong|ot|olimits|olinebreak)(?![a-zA-Z])/;

function repairLatexJson(src) {
  let out = '';
  let inStr = false;
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (!inStr) {
      out += ch;
      if (ch === '"') inStr = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = false;
      out += ch;
      i++;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= n) {
        out += '\\\\';
        i++;
        continue;
      }
      const nx = src[i + 1];
      if (nx === '"' || nx === '\\' || nx === '/') {
        out += ch + nx;
        i += 2;
        continue;
      }
      if (nx === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
        out += src.slice(i, i + 6);
        i += 6;
        continue;
      }
      if (LATEX_AMBIGUOUS_RE.test(src.slice(i + 1, i + 1 + MAX_CMD_LEN))) {
        out += '\\\\'; // 只补一个反斜杠，命令字母原样保留
        i++;
        continue;
      }
      if (nx === 'n' || nx === 'r' || nx === 't' || nx === 'b' || nx === 'f') {
        out += ch + nx; // 合法的换行/制表等转义，保持原样
        i += 2;
        continue;
      }
      out += '\\\\';
      i++;
      continue;
    }
    if (ch === '\n') {
      out += '\\n';
      i++;
      continue;
    }
    if (ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\t') {
      out += '\\t';
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function walkStrings(node, visit) {
  if (typeof node === 'string') {
    visit(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) walkStrings(item, visit);
    return;
  }
  if (node && typeof node === 'object') {
    for (const key of Object.keys(node)) walkStrings(node[key], visit);
  }
}

function hasControlCharDefect(obj) {
  let defect = false;
  walkStrings(obj, (s) => {
    if (defect) return;
    if (CONTROL_DEFECT_RE.test(s) || NEWLINE_RESIDUE_RE.test(s)) defect = true;
  });
  return defect;
}

function decodeText(bytes) {
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  try {
    return utf8.decode(bytes).replace(/^\uFEFF/, '');
  } catch {
    try {
      return new TextDecoder('gbk').decode(bytes).replace(/^\uFEFF/, '');
    } catch {
      return Buffer.from(bytes).toString('latin1');
    }
  }
}

function parseBankText(text, relName) {
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (parsed !== null && !hasControlCharDefect(parsed)) {
    return { bank: parsed, repaired: false };
  }
  const repairedText = repairLatexJson(text);
  let obj;
  try {
    obj = JSON.parse(repairedText);
  } catch (err) {
    throw new Error(`JSON 解析失败（修复后仍非法）：${relName} — ${err.message}`);
  }
  return { bank: obj, repaired: true };
}

/* ------------------------------------------------------------------ *
 * 3. 校验与质量统计
 * ------------------------------------------------------------------ */
function braceImbalance(s) {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth < 0) return true;
    }
  }
  return depth !== 0;
}

function normalizeStem(s) {
  return String(s || '').replace(/\s+/g, '').toLowerCase();
}

function validateBank(bank, relName) {
  const errors = [];
  const warnings = [];
  let missingTags = 0;
  let unbalanced = 0;
  const seenIds = new Set();
  const stemSeen = new Map();
  let duplicateStems = 0;

  const questions = bank.questions;
  for (let idx = 0; idx < questions.length; idx++) {
    const q = questions[idx];
    const label = `${relName} 第 ${idx + 1} 题`;
    if (!q || typeof q !== 'object' || Array.isArray(q)) {
      errors.push(`${label}：不是对象`);
      continue;
    }
    const qId = String(q.id || `Q${String(idx + 1).padStart(3, '0')}`).trim();
    if (seenIds.has(qId)) errors.push(`${label}：题号重复 "${qId}"`);
    seenIds.add(qId);

    if (typeof q.stem !== 'string' || !q.stem.trim()) {
      errors.push(`${label}（${qId}）：题干为空`);
    } else {
      const key = normalizeStem(q.stem);
      if (key) {
        if (stemSeen.has(key)) duplicateStems++;
        else stemSeen.set(key, qId);
      }
    }

    if (q.kind !== 'proof') {
      const options = Array.isArray(q.options) ? q.options : [];
      if (options.length < 2) {
        errors.push(`${label}（${qId}）：选项少于 2 个`);
      }
      const optionIds = new Set(
        options.map((o) => (o && typeof o === 'object' ? String(o.id || '').trim() : '')).filter(Boolean)
      );
      const correct = Array.isArray(q.correctOptionIds) ? q.correctOptionIds : [];
      if (!correct.length) {
        errors.push(`${label}（${qId}）：缺少 correctOptionIds`);
      } else {
        for (const cid of correct) {
          if (!optionIds.has(String(cid || '').trim())) {
            errors.push(`${label}（${qId}）：correctOptionIds 含未知选项 "${cid}"`);
          }
        }
      }
    }

    const tags = Array.isArray(q.tags) ? q.tags.filter((t) => typeof t === 'string' && t.trim()) : [];
    if (!tags.length) missingTags++;

    walkStrings(q, (s) => {
      if (braceImbalance(s)) unbalanced++;
    });
  }

  if (unbalanced) warnings.push(`${relName}：${unbalanced} 处文本 LaTeX 花括号不平衡`);
  if (duplicateStems) warnings.push(`${relName}：${duplicateStems} 处重复题干`);
  if (missingTags) warnings.push(`${relName}：${missingTags} 题缺少 tags`);

  return { errors, warnings, missingTags, unbalanced, duplicateStems };
}

function tally(list) {
  const map = new Map();
  for (const name of list) {
    if (!name) continue;
    map.set(name, (map.get(name) || 0) + 1);
  }
  return [...map.entries()].map(([name, count]) => ({ name, count }));
}

function summarizeBank(bank) {
  const questions = bank.questions;
  const categories = [];
  const originTypes = [];
  const tags = [];
  let choiceCount = 0;
  let proofCount = 0;
  for (const q of questions) {
    if (!q || typeof q !== 'object' || Array.isArray(q)) continue;
    if (q.kind === 'proof') proofCount++;
    else choiceCount++;
    if (typeof q.category === 'string' && q.category.trim()) categories.push(q.category.trim());
    if (typeof q.originType === 'string' && q.originType.trim()) originTypes.push(q.originType.trim());
    if (Array.isArray(q.tags)) {
      for (const t of q.tags) if (typeof t === 'string' && t.trim()) tags.push(t.trim());
    }
  }
  return {
    totalCount: questions.length,
    choiceCount,
    proofCount,
    categories: tally(categories),
    originTypes: tally(originTypes),
    tags: tally(tags),
    issuesCount: Array.isArray(bank.issues) ? bank.issues.length : 0
  };
}

/* ------------------------------------------------------------------ *
 * 4. 输出
 * ------------------------------------------------------------------ */
function escapeForScript(json) {
  return json
    .replace(/<\//g, '<\\/')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function safeChunkName(relPath) {
  const base = relPath.replace(/\.json$/i, '');
  const slug = base
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 48);
  return (slug || 'bank') + '-' + shortHash(relPath);
}

function listBankFiles(local) {
  const names = [];
  function visit(dir, prefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = entry.name;
      if (name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        const lower = name.toLowerCase();
        if (['_chunks', '_local_chunks', 'backup', 'backups'].includes(lower)) continue;
        // 在根目录选择来源，不进入另一来源的子目录。
        if (!prefix && (lower === 'local') !== local) continue;
        visit(path.join(dir, name), prefix + name + '/');
      } else if ((prefix || !local) && entry.isFile() && /\.json$/i.test(name)) {
        names.push(prefix + name);
      }
    }
  }
  visit(banksDir, '');
  return names.sort();
}

function isBackup(bank) {
  return bank && typeof bank === 'object' && !('questions' in bank)
    && ('backupFormat' in bank || 'stats' in bank || /backup/i.test(bank.format || bank.type || ''));
}

function allocateBankId(bank, relName, local, ids) {
  const stem = relName.replace(/\.json$/i, '');
  const fallback = local ? stem.slice(stem.indexOf('/') + 1) : stem;
  let clean = String(bank.bankId || fallback).trim();
  if (local) clean = clean.replace(/^(?:local:)+/i, '').trim();
  if (!clean) clean = 'bank-' + shortHash(relName);
  let id = clean;
  if (local) {
    id = 'local:' + clean;
    if (ids.has(id)) {
      const suffix = id + '__' + shortHash(relName);
      id = suffix;
      for (let i = 2; ids.has(id); i++) id = `${suffix}__${i}`;
    }
  } else if (/^local:/i.test(id)) {
    throw new Error(`官方 bankId 不可使用保留前缀 local:：${relName}`);
  } else if (ids.has(id)) {
    throw new Error(`官方 bankId 重复 "${id}"：${ids.get(id)}、${relName}`);
  }
  ids.set(id, relName);
  return id;
}

function planSource(source) {
  const local = source === 'local';
  const chunkDir = local ? '_local_chunks' : '_chunks';
  const manifest = local ? '_local_manifest.js' : '_manifest.js';
  const ids = new Map();
  const chunks = new Map();
  const banks = [];
  const catalog = [];
  let errors = 0;
  let questions = 0;
  for (const relName of listBankFiles(local)) {
    const text = decodeText(fs.readFileSync(path.join(banksDir, relName)));
    const { bank, repaired } = parseBankText(text, relName);
    if (isBackup(bank)) continue;
    if (!Array.isArray(bank?.questions)) throw new Error(`题库结构非法（缺少 questions 数组）：${relName}`);
    if (repaired) console.log(`  [Auto-Fix] 已修复 LaTeX：${relName}`);
    bank.bankId = allocateBankId(bank, relName, local, ids);
    const stats = validateBank(bank, relName);
    for (const w of stats.warnings) console.warn(`  [WARN] ${w}`);
    for (const e of stats.errors) console.warn(`  [ERROR] ${e}`);
    errors += stats.errors.length;
    questions += bank.questions.length;

    const json = JSON.stringify(bank);
    const contentDigest = createHash('sha256').update(json).digest('hex').slice(0, 8);
    const slug = safeChunkName(relName);
    let name = `${slug}.${contentDigest}.bank.js`;
    for (let i = 2; chunks.has(name); i++) name = `${slug}-${i}.${contentDigest}.bank.js`;
    const fileJson = escapeForScript(JSON.stringify(relName));
    const bankJson = escapeForScript(json);
    chunks.set(name, '/* Auto-generated bank chunk - do not edit manually */\n' +
      `window.__PQ_REGISTER_BANK__(${fileJson}, ${bankJson});\n`);
    if (!local && ALSO_CATALOG) catalog.push(`  {"fileName": ${fileJson}, "bank": ${bankJson}}`);
    banks.push({
      bankId: bank.bankId,
      source,
      fileName: relName,
      chunkFile: `${chunkDir}/${name}`,
      contentDigest,
      subject: String(bank.subject || '').trim(),
      title: String(bank.title || relName.replace(/\.json$/i, '')).trim(),
      description: String(bank.description || '').trim(),
      bankVersion: String(bank.bankVersion || '').trim(),
      ...summarizeBank(bank)
    });
  }

  const manifestJson = escapeForScript(JSON.stringify({ version: 2, banks }, null, 2));
  const manifestJs = local
    ? '/* Auto-generated local bank manifest (gitignored) - do not edit manually */\n' +
      `window.__PORTABLE_QUIZ_LOCAL_MANIFEST__ = ${manifestJson};\n`
    : '/* Auto-generated bank manifest - do not edit manually */\n' +
      `window.__PORTABLE_QUIZ_MANIFEST__ = ${manifestJson};\n`;
  const catalogJs = !local && ALSO_CATALOG
    ? '/* Auto-generated question bank catalog - do not edit manually */\n' +
      `window.__PORTABLE_QUIZ_CATALOG__ = [\n${catalog.join(',\n')}\n];\n`
    : null;
  console.log(`  [${source}] ${banks.length} 套题库 / ${questions} 题 / 校验错误 ${errors}`);
  if (STRICT && errors) throw new Error('--strict：存在题级校验错误，构建失败');
  return { chunkDir, chunks, manifest, manifestJs, catalogJs };
}

function stageFile(file, content, staged) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info) {
    if (!info.isFile()) throw new Error(`输出不是普通文件：${file}`);
    if (fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') === content) return;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'wx');
  staged.set(tmp, file);
  try {
    fs.writeFileSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
}

function publish(plans) {
  const staged = new Map();
  const stale = [];
  try {
    for (const { chunkDir, chunks, manifest, manifestJs, catalogJs } of plans) {
      const dir = path.join(banksDir, chunkDir);
      const info = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!info) fs.mkdirSync(dir);
      else if (!info.isDirectory()) throw new Error(`分片目录非法：${dir}`);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.bank.js') && !chunks.has(entry.name)) {
          stale.push(path.join(dir, entry.name));
        }
      }
      if (chunkDir === '_chunks' && !catalogJs) {
        const legacy = path.join(banksDir, '_catalog.js');
        if (fs.lstatSync(legacy, { throwIfNoEntry: false })?.isFile()) stale.push(legacy);
      }
      for (const [name, js] of chunks) stageFile(path.join(dir, name), js, staged);
      if (catalogJs) stageFile(path.join(banksDir, '_catalog.js'), catalogJs, staged);
      stageFile(path.join(banksDir, manifest), manifestJs, staged);
    }
    // Map 保留插入顺序：每个来源先发布新分片，再切换清单，最后才删除旧分片。
    for (const [tmp, file] of staged) {
      fs.renameSync(tmp, file);
      staged.delete(tmp);
    }
    for (const file of stale) fs.unlinkSync(file);
  } finally {
    for (const tmp of staged.keys()) fs.rmSync(tmp, { force: true });
  }
}

try {
  const sources = mode === '--all' ? ['official', 'local'] : [mode.slice(2)];
  publish(sources.map(planSource));
} catch (err) {
  console.error(`[build-banks] ${err.message}`);
  process.exitCode = 1;
}
