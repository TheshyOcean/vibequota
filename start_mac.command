#!/bin/bash
set -e

cd "$(dirname "$0")"

echo "============================================================"
echo "  VibeQuota — 多 Agent 额度看板与全自动同步启动器 (macOS)"
echo "============================================================"

PYTHON_BIN="python3"
if [ -d ".venv" ] && [ -x ".venv/bin/python3" ]; then
  PYTHON_BIN=".venv/bin/python3"
fi

if ! command -v "$PYTHON_BIN" >/dev/null 2>&1; then
  echo "[错误] 未找到 python3，请先安装 Python 3.9+。"
  read -p "按回车键退出..."
  exit 1
fi

# 检查是否首次运行需要创建虚拟环境并安装依赖
if [ ! -d ".venv" ]; then
  echo "[提示] 正在创建独立虚拟环境 .venv 并安装依赖 (requests, beautifulsoup4, playwright)..."
  python3 -m venv .venv
  PYTHON_BIN=".venv/bin/python3"
  "$PYTHON_BIN" -m pip install --upgrade pip >/dev/null 2>&1 || true
  "$PYTHON_BIN" -m pip install -r requirements.txt
  echo "[提示] 正在安装 Playwright Chromium 内核（如已安装会自动跳过）..."
  "$PYTHON_BIN" -m playwright install chromium || true
fi

if [ ! -d "browser_profile" ]; then
  echo ""
  echo "[首次使用] 尚未检测到 browser_profile/ 登录态目录。"
  read -p "是否现在打开浏览器登录 ChatGPT / Claude / Gemini 账号？[Y/n]: " choice
  if [[ -z "$choice" || "$choice" =~ ^[Yy]$ ]]; then
    "$PYTHON_BIN" desktop_sync_server.py --login
  fi
fi

echo ""
echo "[启动] 正在启动 VibeQuota 本地同步服务 (http://127.0.0.1:8787/)..."
exec "$PYTHON_BIN" desktop_sync_server.py --open
