#!/bin/bash
# Pocket Quiz V2.0 — 本地硬盘持久化模式（macOS / Linux 双击或命令行运行）
# 优先使用 Node（scripts/local-server.mjs）；没有 Node 时使用 Python 3 标准库实现（scripts/local-server.py）。
# 进度保存到被 Git 忽略的 data/progress.json，仅监听 127.0.0.1。
cd "$(dirname "$0")" || exit 1

if command -v node >/dev/null 2>&1 && [ -f "./scripts/local-server.mjs" ]; then
  exec node ./scripts/local-server.mjs "$@"
fi

if command -v python3 >/dev/null 2>&1 && [ -f "./scripts/local-server.py" ]; then
  echo "  未检测到 Node，改用 Python 3 回退方案 ..." >&2
  exec python3 ./scripts/local-server.py "$@"
fi

echo "未找到 node 或 python3，无法启动本地硬盘持久化服务。" >&2
echo "请安装 Node.js（推荐）或 Python 3 后重试；也可以直接双击 index.html 使用浏览器存储模式。" >&2
exit 1
