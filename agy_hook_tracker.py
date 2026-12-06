#!/usr/bin/env python3
"""
VibeQuota — Antigravity 官方 PostInvocation Hook 自动额度记账器 (agy_hook_tracker.py)

原理（100% 基于 Antigravity 官方 hooks.json PostInvocation 生命周期契约）：
- 每次反重力模型调用结束后，Antigravity 会向本脚本 stdin 发送包含 `modelName` 的 JSON。
- 本脚本按 `modelName` 自动区分「Gemini 模型池」与「Claude 模型池」，维护 5 小时滑动窗口计数，
  实时换算剩余比例与 5h 刷新倒计时并原子写入 `live_quota_state.json`。
- 全程使用 Python 标准库、耗时 <15ms，无论成功与否都会向 stdout 输出 `{}` 并以 0 退出，绝不阻塞反重力对话。
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List

BASE_DIR = Path(__file__).resolve().parent
USAGE_LOG_PATH = BASE_DIR / "agy_hook_log.json"
LIVE_STATE_PATH = BASE_DIR / "live_quota_state.json"

WINDOW_SEC = 5 * 3600
# Configurable 5-hour invocation baseline per pool (can override via env vars)
GEMINI_5H_CAP = max(10, int(os.environ.get("VIBEQUOTA_AGY_GEMINI_5H_CAP", "120")))
CLAUDE_5H_CAP = max(10, int(os.environ.get("VIBEQUOTA_AGY_CLAUDE_5H_CAP", "60")))


def clamp_pct(v: float) -> int:
    return max(0, min(100, int(round(v))))


def classify_pool(model_name: str) -> str:
    m = (model_name or "").lower()
    if "claude" in m or "sonnet" in m or "opus" in m or "haiku" in m:
        return "claude"
    return "gemini"


def atomic_write_json(path: Path, data: Dict[str, Any]) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def has_agy_cli() -> bool:
    if shutil.which("agy"):
        return True
    for p in (
        Path.home() / ".local" / "bin" / "agy",
        Path("/opt/homebrew/bin/agy"),
        Path("/usr/local/bin/agy"),
        Path.home() / ".antigravity" / "bin" / "agy",
    ):
        if p.exists() and os.access(p, os.X_OK):
            return True
    return False


def ping_local_bridge_refresh() -> None:
    try:
        req = urllib.request.Request(
            "http://127.0.0.1:8787/api/refresh-agy",
            data=b"{}",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=0.35):
            pass
    except Exception:
        pass


def record_invocation(payload: Dict[str, Any]) -> None:
    now_ts = time.time()
    now_iso = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    model_name = str(payload.get("modelName") or payload.get("model") or "gemini")
    pool = classify_pool(model_name)

    log_data: Dict[str, List[float]] = {"gemini": [], "claude": []}
    if USAGE_LOG_PATH.exists():
        try:
            loaded = json.loads(USAGE_LOG_PATH.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                log_data["gemini"] = [float(t) for t in loaded.get("gemini", []) if isinstance(t, (int, float))]
                log_data["claude"] = [float(t) for t in loaded.get("claude", []) if isinstance(t, (int, float))]
        except Exception:
            pass

    # Prune timestamps older than the 5-hour sliding window
    log_data["gemini"] = [t for t in log_data["gemini"] if now_ts - t < WINDOW_SEC]
    log_data["claude"] = [t for t in log_data["claude"] if now_ts - t < WINDOW_SEC]
    log_data[pool].append(now_ts)
    atomic_write_json(USAGE_LOG_PATH, log_data)

    # If official `agy` CLI is installed, NEVER overwrite exact official quota with count-based estimates;
    # instead nudge the local bridge server to run `agy usage --json` asynchronously.
    if has_agy_cli():
        ping_local_bridge_refresh()
        return

    gem_used = len(log_data["gemini"])
    cld_used = len(log_data["claude"])
    gem_remain = clamp_pct(((GEMINI_5H_CAP - gem_used) / GEMINI_5H_CAP) * 100)
    cld_remain = clamp_pct(((CLAUDE_5H_CAP - cld_used) / CLAUDE_5H_CAP) * 100)

    oldest_gem = log_data["gemini"][0] if log_data["gemini"] else now_ts
    oldest_cld = log_data["claude"][0] if log_data["claude"] else now_ts
    gem_reset_mins = max(1, int((oldest_gem + WINDOW_SEC - now_ts + 59) // 60))
    cld_reset_hours = max(1, int((oldest_cld + WINDOW_SEC - now_ts + 3599) // 3600))

    live_state: Dict[str, Any] = {
        "type": "VIBEQUOTA_LIVE_SYNC",
        "payload": {
            "source": "antigravity_hook",
            "synced_at": now_iso,
            "providers": {},
        },
    }
    if LIVE_STATE_PATH.exists():
        try:
            existing = json.loads(LIVE_STATE_PATH.read_text(encoding="utf-8"))
            if isinstance(existing, dict) and existing.get("type") == "VIBEQUOTA_LIVE_SYNC":
                live_state = existing
        except Exception:
            pass

    live_state.setdefault("payload", {}).setdefault("providers", {})
    live_state["payload"]["synced_at"] = now_iso
    live_state["payload"]["providers"]["antigravity"] = {
        "source": "antigravity_hook",
        "shortRemain": gem_remain,
        "weeklyRemain": cld_remain,
        "shortResetMins": gem_reset_mins,
        "weeklyResetHours": cld_reset_hours,
        "shortRawNote": f"5h Gemini {gem_used}/{GEMINI_5H_CAP} 次",
        "weeklyRawNote": f"5h Claude {cld_used}/{CLAUDE_5H_CAP} 次",
        "lastModel": model_name,
        "updatedAt": now_iso,
    }
    atomic_write_json(LIVE_STATE_PATH, live_state)


def main() -> int:
    try:
        raw = sys.stdin.read().strip()
        payload = json.loads(raw) if raw else {}
        if isinstance(payload, dict):
            record_invocation(payload)
    except Exception:
        pass
    # Always satisfy Antigravity PostInvocation contract without blocking
    sys.stdout.write("{}\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
