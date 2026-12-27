#!/bin/bash
cd "$(dirname "$0")"
echo "================================================================"
echo "  正在扫描 banks/**/*.json 并更新 banks/_catalog.js ..."
echo "================================================================"

python3 - << 'PYEOF'
import json, os, re

banks_dir = os.path.join(os.getcwd(), "banks")
os.makedirs(banks_dir, exist_ok=True)
files = []
for root, dirs, fns in os.walk(banks_dir):
    dirs.sort()
    for fn in sorted(fns):
        if fn.lower().endswith(".json"):
            files.append(os.path.join(root, fn))

entries = []
total_q = 0
for fp in files:
    rel_name = os.path.relpath(fp, banks_dir).replace("\\", "/")
    raw = open(fp, "rb").read()
    try:
        txt = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        txt = raw.decode("gbk")
    try:
        obj = json.loads(txt)
    except Exception:
        fixed = re.sub(r'\\(?!(?:["\\/]|u[0-9a-fA-F]{4}|[nrt](?![a-zA-Z])))', r'\\\\', txt)
        obj = json.loads(fixed)
    qs = obj.get("questions", [])
    total_q += len(qs)
    entries.append({"fileName": rel_name, "bank": obj})
    print(f"  [OK] {rel_name} ({len(qs)} 题)")

payload = json.dumps(entries, ensure_ascii=False, indent=2).replace("</", "<\\/")
out_js = "/* Auto-generated question bank catalog - do not edit manually */\nwindow.__PORTABLE_QUIZ_CATALOG__ = " + payload + ";\n"
tmp_p = os.path.join(banks_dir, "_catalog.js.tmp")
out_p = os.path.join(banks_dir, "_catalog.js")
with open(tmp_p, "w", encoding="utf-8") as f:
    f.write(out_js)
os.replace(tmp_p, out_p)

print(f"\n汇总完成！共载入 {len(entries)} 套题库，合计 {total_q} 道题目。")
PYEOF

open "./index.html" 2>/dev/null || true
