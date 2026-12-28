#!/bin/bash
# Pocket Quiz V2.0 — 刷新题库目录（macOS / Linux 双击或命令行运行）
# 优先使用 Node；没有 Node 时使用内嵌 Python 3。双击只刷新个人题库。
cd "$(dirname "$0")" || exit 1

mode=
for arg in "$@"; do
  case "$arg" in
    --local|--official|--all) mode=$arg ;;
  esac
done
if [ -z "$mode" ]; then
  mode=--local
  set -- "$mode" "$@"
fi
case "$mode" in
  --local) echo "仅扫描 banks/local/ 个人题库，不修改 Git 跟踪的官方文件。重建官方题库请传入 --official。" ;;
  --official) echo "正在重建官方题库（不修改个人题库）..." ;;
  --all) echo "正在重建官方及个人题库..." ;;
esac

if command -v node >/dev/null 2>&1 && [ -f "./scripts/build-banks.mjs" ]; then
  node ./scripts/build-banks.mjs "$@"
  status=$?
  if [ $status -eq 0 ]; then
    if [ -f ./index.html ]; then open "./index.html" 2>/dev/null || true; fi
  else
    echo "构建失败（退出码 $status）"
  fi
  exit $status
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "未找到 node，也未找到 python3，无法重建题库目录。"
  echo "请安装 Node.js（推荐）或 Python 3 后重试。"
  exit 1
fi

echo "  未检测到 Node，改用内嵌 Python 3 回退方案 ..."

python3 - "$@" << 'PYEOF'
# -*- coding: utf-8 -*-
import hashlib
import json
import os
import re
import sys

ARGS = set(sys.argv[1:])
ALSO_CATALOG = '--also-catalog' in ARGS
STRICT = '--strict' in ARGS
MODES = ARGS & {'--local', '--official', '--all'}
if len(MODES) != 1 or ARGS - MODES - {'--strict', '--also-catalog'} or ('--local' in MODES and ALSO_CATALOG):
    sys.exit('用法：刷新题库目录.command [--local | --official | --all] [--strict] [--also-catalog（仅官方）]')
MODE = MODES.pop()
banks_dir = 'banks'

# 仅需覆盖以 b / f / n / r / t 开头的命令（其余非法转义在解析阶段必然报错，走默认分支）
LATEX_AMBIGUOUS_COMMANDS = [
    'frac', 'tfrac', 'forall', 'fbox',
    'beta', 'binom', 'begin', 'bar', 'bmod', 'big', 'Big', 'bigg', 'Bigg',
    'bigl', 'bigr', 'biggl', 'biggr', 'bold', 'boldsymbol', 'boxed', 'bmatrix', 'bm', 'bot',
    'neq', 'ne', 'nabla', 'notin', 'nu', 'neg', 'nexists', 'nsubseteq', 'nsupseteq',
    'nleq', 'ngeq', 'nmid', 'nparallel', 'nsim', 'ncong', 'not', 'nolimits', 'nolinebreak',
    'right', 'rho', 'rightarrow', 'Rightarrow', 'rightleftharpoons', 'rangle', 'rceil', 'rfloor',
    'times', 'to', 'tan', 'tanh', 'text', 'textrm', 'textbf', 'textit', 'textnormal',
    'textsf', 'texttt', 'theta', 'tau', 'triangle', 'therefore', 'top', 'tilde', 'tbinom', 'tiny',
]
LATEX_AMBIGUOUS_RE = re.compile('^(?:' + '|'.join(LATEX_AMBIGUOUS_COMMANDS) + ')(?![A-Za-z])')
MAX_CMD_LEN = 24
HEX4_RE = re.compile(r'[0-9a-fA-F]{4}')
CONTROL_DEFECT_RE = re.compile('[\x08\x09\x0c\x0d]')
NEWLINE_RESIDUE_RE = re.compile(
    '\n(?:eq|abla|otin|exists|subseteq|supseteq|leq|geq|mid|parallel|sim|cong|ot|olimits|olinebreak)(?![A-Za-z])'
)

BASE36 = '0123456789abcdefghijklmnopqrstuvwxyz'


def to_base36(n):
    if n == 0:
        return '0'
    out = ''
    while n:
        n, r = divmod(n, 36)
        out = BASE36[r] + out
    return out


def short_hash(s):
    """与 assets/app.js 的 FNV-1a 32 位短哈希（UTF-16 码元 + base36）完全一致"""
    h = 2166136261
    data = s.encode('utf-16-le', 'surrogatepass')
    for i in range(0, len(data), 2):
        unit = data[i] | (data[i + 1] << 8)
        h = ((h ^ unit) * 16777619) & 0xFFFFFFFF
    return to_base36(h)


def repair_latex_json(src):
    out = []
    in_str = False
    i = 0
    n = len(src)
    while i < n:
        ch = src[i]
        if not in_str:
            out.append(ch)
            if ch == '"':
                in_str = True
            i += 1
            continue
        if ch == '"':
            in_str = False
            out.append(ch)
            i += 1
            continue
        if ch == '\\':
            if i + 1 >= n:
                out.append('\\\\')
                i += 1
                continue
            nx = src[i + 1]
            if nx in ('"', '\\', '/'):
                out.append(ch)
                out.append(nx)
                i += 2
                continue
            if nx == 'u' and HEX4_RE.fullmatch(src[i + 2:i + 6]):
                out.append(src[i:i + 6])
                i += 6
                continue
            if LATEX_AMBIGUOUS_RE.match(src[i + 1:i + 1 + MAX_CMD_LEN]):
                out.append('\\\\')
                i += 1
                continue
            if nx in ('n', 'r', 't', 'b', 'f'):
                out.append(ch)
                out.append(nx)
                i += 2
                continue
            out.append('\\\\')
            i += 1
            continue
        if ch == '\n':
            out.append('\\n')
            i += 1
            continue
        if ch == '\r':
            i += 1
            continue
        if ch == '\t':
            out.append('\\t')
            i += 1
            continue
        out.append(ch)
        i += 1
    return ''.join(out)


def iter_strings(node):
    if isinstance(node, str):
        yield node
    elif isinstance(node, list):
        for item in node:
            for s in iter_strings(item):
                yield s
    elif isinstance(node, dict):
        for value in node.values():
            for s in iter_strings(value):
                yield s


def has_control_defect(node):
    for s in iter_strings(node):
        if CONTROL_DEFECT_RE.search(s) or NEWLINE_RESIDUE_RE.search(s):
            return True
    return False


def decode_text(path):
    with open(path, 'rb') as f:
        raw = f.read()
    try:
        return raw.decode('utf-8-sig')
    except UnicodeDecodeError:
        try:
            return raw.decode('gbk')
        except Exception:
            return raw.decode('latin-1')


def parse_bank_text(text, rel_name):
    parsed = None
    try:
        parsed = json.loads(text)
    except Exception:
        parsed = None
    if parsed is not None and not has_control_defect(parsed):
        return parsed, False
    repaired = repair_latex_json(text)
    try:
        obj = json.loads(repaired)
    except Exception as err:
        sys.stderr.write('[build-banks] JSON 解析失败（修复后仍非法）：%s — %s\n' % (rel_name, err))
        sys.exit(1)
    return obj, True


def brace_imbalance(s):
    depth = 0
    i = 0
    while i < len(s):
        ch = s[i]
        if ch == '\\':
            i += 2
            continue
        if ch == '{':
            depth += 1
        elif ch == '}':
            depth -= 1
            if depth < 0:
                return True
        i += 1
    return depth != 0


def normalize_stem(s):
    return re.sub(r'\s+', '', s or '').lower()


def validate_bank(bank, rel_name):
    errors = []
    warnings = []
    missing_tags = 0
    unbalanced = 0
    duplicate_stems = 0
    seen_ids = set()
    stem_seen = set()

    questions = bank['questions']
    for idx, q in enumerate(questions):
        label = '%s 第 %d 题' % (rel_name, idx + 1)
        if not isinstance(q, dict):
            errors.append('%s：不是对象' % label)
            continue
        q_id = str(q.get('id') or ('Q%03d' % (idx + 1))).strip()
        if q_id in seen_ids:
            errors.append('%s：题号重复 "%s"' % (label, q_id))
        seen_ids.add(q_id)

        stem = q.get('stem')
        if not isinstance(stem, str) or not stem.strip():
            errors.append('%s（%s）：题干为空' % (label, q_id))
        else:
            key = normalize_stem(stem)
            if key:
                if key in stem_seen:
                    duplicate_stems += 1
                else:
                    stem_seen.add(key)

        if q.get('kind') != 'proof':
            options = q.get('options')
            options = options if isinstance(options, list) else []
            if len(options) < 2:
                errors.append('%s（%s）：选项少于 2 个' % (label, q_id))
            option_ids = set()
            for o in options:
                if isinstance(o, dict):
                    oid = str(o.get('id') or '').strip()
                    if oid:
                        option_ids.add(oid)
            correct = q.get('correctOptionIds')
            correct = correct if isinstance(correct, list) else []
            if not correct:
                errors.append('%s（%s）：缺少 correctOptionIds' % (label, q_id))
            else:
                for cid in correct:
                    if str(cid or '').strip() not in option_ids:
                        errors.append('%s（%s）：correctOptionIds 含未知选项 "%s"' % (label, q_id, cid))

        tags = q.get('tags')
        tags = [t for t in tags if isinstance(t, str) and t.strip()] if isinstance(tags, list) else []
        if not tags:
            missing_tags += 1

        for s in iter_strings(q):
            if brace_imbalance(s):
                unbalanced += 1

    if unbalanced:
        warnings.append('%s：%d 处文本 LaTeX 花括号不平衡' % (rel_name, unbalanced))
    if duplicate_stems:
        warnings.append('%s：%d 处重复题干' % (rel_name, duplicate_stems))
    if missing_tags:
        warnings.append('%s：%d 题缺少 tags' % (rel_name, missing_tags))

    return {
        'errors': errors,
        'warnings': warnings,
        'missingTags': missing_tags,
        'unbalanced': unbalanced,
        'duplicateStems': duplicate_stems,
    }


def tally(values):
    counts = {}
    for name in values:
        if not name:
            continue
        counts[name] = counts.get(name, 0) + 1
    return [{'name': name, 'count': count} for name, count in counts.items()]


def summarize_bank(bank):
    categories = []
    origin_types = []
    tags = []
    choice_count = 0
    proof_count = 0
    for q in bank['questions']:
        if not isinstance(q, dict):
            continue
        if q.get('kind') == 'proof':
            proof_count += 1
        else:
            choice_count += 1
        category = q.get('category')
        if isinstance(category, str) and category.strip():
            categories.append(category.strip())
        origin = q.get('originType')
        if isinstance(origin, str) and origin.strip():
            origin_types.append(origin.strip())
        q_tags = q.get('tags')
        if isinstance(q_tags, list):
            for t in q_tags:
                if isinstance(t, str) and t.strip():
                    tags.append(t.strip())
    issues = bank.get('issues')
    return {
        'totalCount': len(bank['questions']),
        'choiceCount': choice_count,
        'proofCount': proof_count,
        'categories': tally(categories),
        'originTypes': tally(origin_types),
        'tags': tally(tags),
        'issuesCount': len(issues) if isinstance(issues, list) else 0,
    }


def escape_for_script(text):
    return text.replace('</', '<\\/').replace('\u2028', '\\u2028').replace('\u2029', '\\u2029')


def stage_file(path, content, staged):
    if os.path.lexists(path):
        if os.path.islink(path) or not os.path.isfile(path):
            sys.exit('输出不是普通文件：' + path)
        with open(path, encoding='utf-8', newline='') as f:
            if f.read().replace('\r\n', '\n') == content:
                return
    tmp = '%s.%d.tmp' % (path, os.getpid())
    with open(tmp, 'x', encoding='utf-8', newline='') as f:
        staged.append((tmp, path))
        f.write(content)


def safe_chunk_name(rel_path):
    base = re.sub(r'\.json$', '', rel_path, flags=re.IGNORECASE)
    slug = re.sub(r'[^A-Za-z0-9]+', '-', base).strip('-').lower()[:48]
    return (slug or 'bank') + '-' + short_hash(rel_path)


def list_bank_files(local):
    names = []

    def visit(directory, prefix):
        with os.scandir(directory) as entries:
            for entry in entries:
                if entry.name.startswith('.') or entry.is_symlink():
                    continue
                lower = entry.name.lower()
                if entry.is_dir():
                    if lower in ('backup', 'backups', '_chunks', '_local_chunks'):
                        continue
                    if not prefix and (lower == 'local') != local:
                        continue
                    visit(entry.path, prefix + entry.name + '/')
                elif (prefix or not local) and lower.endswith('.json') and entry.is_file():
                    names.append(prefix + entry.name)

    visit(banks_dir, '')
    return sorted(names, key=lambda name: name.encode('utf-16-be'))


def allocate_bank_id(bank, rel_name, local, ids):
    stem = rel_name[:-5]
    fallback = stem.split('/', 1)[1] if local else stem
    clean = str(bank.get('bankId') or fallback).strip()
    if local:
        clean = re.sub(r'^(?:local:)+', '', clean, flags=re.I).strip()
    clean = clean or 'bank-' + short_hash(rel_name)
    bank_id = clean
    if local:
        bank_id = 'local:' + clean
        if bank_id in ids:
            suffix = bank_id + '__' + short_hash(rel_name)
            bank_id = suffix
            bump = 2
            while bank_id in ids:
                bank_id = '%s__%d' % (suffix, bump)
                bump += 1
    elif clean.lower().startswith('local:'):
        sys.exit('官方 bankId 不可使用保留前缀 local:：' + rel_name)
    elif bank_id in ids:
        sys.exit('官方 bankId 重复 "%s"：%s、%s' % (bank_id, ids[bank_id], rel_name))
    ids[bank_id] = rel_name
    return bank_id


def plan_source(source):
    local = source == 'local'
    chunk_dir = '_local_chunks' if local else '_chunks'
    manifest = '_local_manifest.js' if local else '_manifest.js'
    ids, chunks = {}, {}
    banks, catalog = [], []
    errors = questions = 0
    for rel_name in list_bank_files(local):
        text = decode_text(os.path.join(banks_dir, rel_name))
        bank, repaired = parse_bank_text(text, rel_name)
        if isinstance(bank, dict) and 'questions' not in bank and (
                'backupFormat' in bank or 'stats' in bank or
                'backup' in str(bank.get('format') or bank.get('type') or '').lower()):
            continue
        if not isinstance(bank, dict) or not isinstance(bank.get('questions'), list):
            sys.exit('题库结构非法（缺少 questions 数组）：' + rel_name)
        if repaired:
            print('  [Auto-Fix] 已修复 LaTeX：' + rel_name)
        bank['bankId'] = allocate_bank_id(bank, rel_name, local, ids)
        stats = validate_bank(bank, rel_name)
        for w in stats['warnings']:
            print('  [WARN] ' + w)
        for e in stats['errors']:
            print('  [ERROR] ' + e)
        errors += len(stats['errors'])
        questions += len(bank['questions'])

        raw = json.dumps(bank, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        digest = hashlib.sha256(raw.encode('utf-8')).hexdigest()[:8]
        slug = safe_chunk_name(rel_name)
        name = '%s.%s.bank.js' % (slug, digest)
        bump = 2
        while name in chunks:
            name = '%s-%d.%s.bank.js' % (slug, bump, digest)
            bump += 1
        file_json = escape_for_script(json.dumps(rel_name, ensure_ascii=False))
        bank_json = escape_for_script(raw)
        chunks[name] = (
            '/* Auto-generated bank chunk - do not edit manually */\n'
            'window.__PQ_REGISTER_BANK__(%s, %s);\n' % (file_json, bank_json)
        )
        if not local and ALSO_CATALOG:
            catalog.append('  {"fileName": %s, "bank": %s}' % (file_json, bank_json))
        banks.append({
            'bankId': bank['bankId'],
            'source': source,
            'fileName': rel_name,
            'chunkFile': chunk_dir + '/' + name,
            'contentDigest': digest,
            'subject': str(bank.get('subject') or '').strip(),
            'title': str(bank.get('title') or rel_name[:-5]).strip(),
            'description': str(bank.get('description') or '').strip(),
            'bankVersion': str(bank.get('bankVersion') or '').strip(),
            **summarize_bank(bank),
        })

    manifest_json = escape_for_script(json.dumps({'version': 2, 'banks': banks}, ensure_ascii=False, indent=2))
    if local:
        manifest_js = ('/* Auto-generated local bank manifest (gitignored) - do not edit manually */\n'
                       'window.__PORTABLE_QUIZ_LOCAL_MANIFEST__ = %s;\n' % manifest_json)
    else:
        manifest_js = ('/* Auto-generated bank manifest - do not edit manually */\n'
                       'window.__PORTABLE_QUIZ_MANIFEST__ = %s;\n' % manifest_json)
    catalog_js = None
    if not local and ALSO_CATALOG:
        catalog_js = ('/* Auto-generated question bank catalog - do not edit manually */\n'
                      'window.__PORTABLE_QUIZ_CATALOG__ = [\n%s\n];\n' % ',\n'.join(catalog))
    print('  [%s] %d 套题库 / %d 题 / 校验错误 %d' % (source, len(banks), questions, errors))
    if STRICT and errors:
        sys.exit('--strict：存在题级校验错误，构建失败')
    return chunk_dir, chunks, manifest, manifest_js, catalog_js


def publish(plans):
    staged, stale = [], []
    try:
        for chunk_dir, chunks, manifest, manifest_js, catalog_js in plans:
            directory = os.path.join(banks_dir, chunk_dir)
            if os.path.islink(directory):
                sys.exit('分片目录非法：' + directory)
            os.makedirs(directory, exist_ok=True)
            with os.scandir(directory) as entries:
                for entry in entries:
                    if entry.is_file(follow_symlinks=False) and entry.name.endswith('.bank.js') and entry.name not in chunks:
                        stale.append(entry.path)
            if chunk_dir == '_chunks' and not catalog_js:
                legacy = os.path.join(banks_dir, '_catalog.js')
                if os.path.isfile(legacy) and not os.path.islink(legacy):
                    stale.append(legacy)
            for name, js in chunks.items():
                stage_file(os.path.join(directory, name), js, staged)
            if catalog_js:
                stage_file(os.path.join(banks_dir, '_catalog.js'), catalog_js, staged)
            stage_file(os.path.join(banks_dir, manifest), manifest_js, staged)
        for tmp, path in staged:
            os.replace(tmp, path)
        for path in stale:
            os.unlink(path)
    finally:
        for tmp, _ in staged:
            if os.path.exists(tmp):
                os.unlink(tmp)


sources = ['official', 'local'] if MODE == '--all' else [MODE[2:]]
publish([plan_source(source) for source in sources])
PYEOF
status=$?

if [ $status -eq 0 ]; then
  if [ -f ./index.html ]; then open "./index.html" 2>/dev/null || true; fi
else
  echo "构建失败（退出码 $status）"
fi
exit $status
