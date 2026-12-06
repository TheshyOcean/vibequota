#!/usr/bin/env python3
"""
VibeQuota — 一键安装 Antigravity 官方 PostInvocation 钩子 (install_agy_hook.py)

安全地将 `vibequota-tracker` 合并写入 `~/.gemini/config/hooks.json`（保留你原有的全部配置），
支持 `--uninstall` 随时一键卸载。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
TRACKER_PATH = BASE_DIR / "agy_hook_tracker.py"
GLOBAL_HOOKS_PATH = Path.home() / ".gemini" / "config" / "hooks.json"
HOOK_KEY = "vibequota-tracker"


def load_hooks(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception as exc:
        print(f"[ERROR] 无法解析现有 {path}: {exc}", file=sys.stderr)
        raise SystemExit(1)


def main() -> int:
    parser = argparse.ArgumentParser(description="安装/卸载 VibeQuota Antigravity PostInvocation 自动额度追踪钩子")
    parser.add_argument("--uninstall", action="store_true", help="从 ~/.gemini/config/hooks.json 移除 VibeQuota 钩子")
    args = parser.parse_args()

    GLOBAL_HOOKS_PATH.parent.mkdir(parents=True, exist_ok=True)
    hooks = load_hooks(GLOBAL_HOOKS_PATH)

    if args.uninstall:
        if HOOK_KEY in hooks:
            del hooks[HOOK_KEY]
            GLOBAL_HOOKS_PATH.write_text(json.dumps(hooks, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            print(f"[OK] 已从 {GLOBAL_HOOKS_PATH} 卸载 {HOOK_KEY}。")
        else:
            print(f"[INFO] {GLOBAL_HOOKS_PATH} 中未安装 {HOOK_KEY}。")
        return 0

    hooks[HOOK_KEY] = {
        "enabled": True,
        "PostInvocation": [
            {
                "type": "command",
                "command": f"python3 \"{TRACKER_PATH}\"",
                "timeout": 5,
            }
        ],
    }
    GLOBAL_HOOKS_PATH.write_text(json.dumps(hooks, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[OK] 已成功安装 Antigravity 官方钩子到: {GLOBAL_HOOKS_PATH}")
    print(f"     钩子脚本: {TRACKER_PATH}")
    print("     下一步: 启动轻量桥接服务即可让在线看板自动显示反重力 Gemini + Claude 双池额度：")
    print(f"     python3 \"{BASE_DIR / 'desktop_sync_server.py'}\" --bridge-only")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
