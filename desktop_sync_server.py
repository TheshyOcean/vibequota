#!/usr/bin/env python3
"""
VibeQuota — Desktop 全自动后台同步服务与本地看板服务器 (desktop_sync_server.py)

核心能力:
1. --login: 启动可视化 Chromium 绑定本地 browser_profile/，一次登录 ChatGPT / Claude / Gemini 即可持久化保存登录态。
2. 后台守护线程: 每隔 --interval 秒 (默认 900s) 静默采集三家 Usage 页面真实余量与倒计时，并调用 monitor_resets.run_once() 巡检官方重置页。
3. 内置本地服务器: 在 http://127.0.0.1:8787/ 托管 index.html，自动注入 30 秒轮询桥接脚本并通过 VIBEQUOTA_LIVE_SYNC 实时校准看板。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import webbrowser
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

import monitor_resets

BASE_DIR = Path(__file__).resolve().parent
PROFILE_DIR = BASE_DIR / "browser_profile"
LIVE_STATE_PATH = BASE_DIR / "live_quota_state.json"
CRAWLER_STATUS_PATH = BASE_DIR / "crawler_status.json"
INDEX_HTML_PATH = BASE_DIR / "index.html"

PROVIDER_URLS: Dict[str, str] = {
    "gpt": "https://chatgpt.com/codex/settings/usage",
    "grok": "https://grok.com/",
    "gemini": "https://gemini.google.com/app",
}

BRIDGE_INJECT_SCRIPT = """
<!-- VibeQuota Local Server Live Sync Bridge -->
<script>
(function () {
  var SYNC_URL = '/api/live-sync';
  async function pullLiveSync() {
    try {
      var res = await fetch(SYNC_URL, { cache: 'no-store' });
      if (!res.ok) return;
      var data = await res.json();
      if (data && data.type === 'VIBEQUOTA_LIVE_SYNC') {
        window.postMessage(data, '*');
      }
    } catch (err) {
      /* silent retry on next tick */
    }
  }
  window.__VIBEQUOTA_LOCAL_SERVER__ = true;
  window.addEventListener('DOMContentLoaded', function () {
    pullLiveSync();
    setInterval(pullLiveSync, 30000);
  });
})();
</script>
"""


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _clamp_pct(val: float) -> int:
    return max(0, min(100, int(round(val))))


def find_agy_cli() -> Optional[str]:
    """Locate the official Antigravity CLI (`agy`) binary across standard macOS/Linux/Windows paths."""
    found = shutil.which("agy")
    if found:
        return found
    candidates = [
        Path.home() / ".local" / "bin" / "agy",
        Path("/opt/homebrew/bin/agy"),
        Path("/usr/local/bin/agy"),
        Path.home() / ".antigravity" / "bin" / "agy",
    ]
    for path in candidates:
        if path.exists() and os.access(path, os.X_OK):
            return str(path)
    return None


def _parse_iso_utc(iso_str: Optional[str]) -> Optional[datetime]:
    if not iso_str or not isinstance(iso_str, str):
        return None
    try:
        cleaned = iso_str.strip()
        if cleaned.endswith("Z"):
            cleaned = cleaned[:-1] + "+00:00"
        dt = datetime.fromisoformat(cleaned)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


def parse_agy_usage_json(raw_data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """
    Parse the official `agy usage --json` output into VibeQuota's dual-pool Antigravity payload.
    Handles both 5-hour and weekly buckets per group, including `disabled: true` when weekly cap is hit.
    """
    if not isinstance(raw_data, dict):
        return None
    groups = raw_data.get("command", {}).get("data", {}).get("groups")
    if not isinstance(groups, list) or not groups:
        return None

    now_dt = datetime.now(timezone.utc)

    def summarize_group(group: Dict[str, Any]) -> Dict[str, Any]:
        buckets = group.get("buckets") or []
        b5h = next((b for b in buckets if isinstance(b, dict) and (b.get("window") == "5h" or "5h" in str(b.get("id", "")).lower())), None)
        bwk = next((b for b in buckets if isinstance(b, dict) and (b.get("window") == "weekly" or "weekly" in str(b.get("id", "")).lower())), None)

        b5h_disabled = bool(b5h and b5h.get("disabled"))
        pct_5h: Optional[int] = None
        if b5h and not b5h_disabled and isinstance(b5h.get("remaining_fraction"), (int, float)):
            pct_5h = _clamp_pct(float(b5h["remaining_fraction"]) * 100.0)

        pct_wk: Optional[int] = None
        if bwk and isinstance(bwk.get("remaining_fraction"), (int, float)):
            pct_wk = _clamp_pct(float(bwk["remaining_fraction"]) * 100.0)

        effective: Optional[int] = None
        active_reset_iso: Optional[str] = None
        binding_window = "5h"

        if pct_wk == 0 or b5h_disabled:
            effective = pct_wk if pct_wk is not None else 0
            active_reset_iso = bwk.get("reset_time") if isinstance(bwk, dict) else None
            binding_window = "weekly"
        elif pct_5h is not None and pct_wk is not None:
            if pct_5h <= pct_wk:
                effective = pct_5h
                active_reset_iso = b5h.get("reset_time") if isinstance(b5h, dict) else None
                binding_window = "5h"
            else:
                effective = pct_wk
                active_reset_iso = bwk.get("reset_time") if isinstance(bwk, dict) else None
                binding_window = "weekly"
        elif pct_5h is not None:
            effective = pct_5h
            active_reset_iso = b5h.get("reset_time") if isinstance(b5h, dict) else None
            binding_window = "5h"
        elif pct_wk is not None:
            effective = pct_wk
            active_reset_iso = bwk.get("reset_time") if isinstance(bwk, dict) else None
            binding_window = "weekly"

        reset_dt = _parse_iso_utc(active_reset_iso)
        reset_mins: Optional[int] = None
        reset_hours: Optional[int] = None
        if reset_dt is not None:
            diff_sec = max(60.0, (reset_dt - now_dt).total_seconds())
            reset_mins = max(1, int((diff_sec + 59) // 60))
            reset_hours = max(1, int((diff_sec + 3599) // 3600))

        return {
            "effective": effective,
            "pct_5h": pct_5h,
            "pct_wk": pct_wk,
            "b5h_disabled": b5h_disabled,
            "binding_window": binding_window,
            "reset_iso": active_reset_iso,
            "reset_5h_iso": b5h.get("reset_time") if isinstance(b5h, dict) else None,
            "reset_wk_iso": bwk.get("reset_time") if isinstance(bwk, dict) else None,
            "reset_mins": reset_mins,
            "reset_hours": reset_hours,
        }

    gem_group = next((g for g in groups if isinstance(g, dict) and "gemini" in str(g.get("name", "")).lower()), groups[0])
    cld_group = next(
        (g for g in groups if isinstance(g, dict) and any(k in str(g.get("name", "")).lower() for k in ("claude", "3p", "gpt"))),
        groups[1] if len(groups) > 1 else None,
    )

    gem = summarize_group(gem_group) if isinstance(gem_group, dict) else None
    cld = summarize_group(cld_group) if isinstance(cld_group, dict) else None
    if not gem and not cld:
        return None

    out: Dict[str, Any] = {
        "source": "antigravity_cli",
        "shortRawNote": "",
        "weeklyRawNote": "",
        "updatedAt": utc_now_iso(),
        "buckets": {},
    }

    note_parts: List[str] = []
    if gem and gem["effective"] is not None:
        out["shortRemain"] = gem["effective"]
        if gem["reset_iso"]:
            out["shortResetAtIso"] = gem["reset_iso"]
        if gem["reset_mins"] is not None:
            out["shortResetMins"] = gem["reset_mins"]
        out["buckets"]["gemini5h"] = {
            "remain": 0 if gem["b5h_disabled"] else gem["pct_5h"],
            "disabled": gem["b5h_disabled"],
            "resetAtIso": gem["reset_5h_iso"],
        }
        out["buckets"]["geminiWeekly"] = {
            "remain": gem["pct_wk"],
            "disabled": False,
            "resetAtIso": gem["reset_wk_iso"],
        }
        if gem["b5h_disabled"]:
            note_parts.append(f"Gemini 周余 {gem['effective']}%（已触周限）")
        elif gem["pct_5h"] is not None and gem["pct_wk"] is not None:
            note_parts.append(f"Gemini 5h {gem['pct_5h']}% · 周 {gem['pct_wk']}%")
        else:
            note_parts.append(f"Gemini {gem['effective']}%")

    if cld and cld["effective"] is not None:
        out["weeklyRemain"] = cld["effective"]
        if cld["reset_iso"]:
            out["weeklyResetAtIso"] = cld["reset_iso"]
        if cld["reset_hours"] is not None:
            out["weeklyResetHours"] = cld["reset_hours"]
        out["buckets"]["claude5h"] = {
            "remain": 0 if cld["b5h_disabled"] else cld["pct_5h"],
            "disabled": cld["b5h_disabled"],
            "resetAtIso": cld["reset_5h_iso"],
        }
        out["buckets"]["claudeWeekly"] = {
            "remain": cld["pct_wk"],
            "disabled": False,
            "resetAtIso": cld["reset_wk_iso"],
        }
        if cld["b5h_disabled"] or cld["pct_wk"] == 0:
            note_parts.append(f"Claude 周余 {cld['effective']}%（已触周限）")
        elif cld["pct_5h"] is not None and cld["pct_wk"] is not None:
            note_parts.append(f"Claude 5h {cld['pct_5h']}% · 周 {cld['pct_wk']}%")
        else:
            note_parts.append(f"Claude {cld['effective']}%")

    if note_parts:
        out["detailNote"] = "官方 agy CLI 实时同步"

    return out


def fetch_antigravity_cli_usage(timeout_sec: int = 18) -> Tuple[Optional[Dict[str, Any]], Dict[str, Any]]:
    """Run official `agy usage --json` and return (parsed_provider_data, diagnostics)."""
    checked_at = utc_now_iso()
    agy_bin = find_agy_cli()
    if not agy_bin:
        return None, {
            "status": "cli_missing",
            "message": "未检测到官方 agy CLI，回退至 Hook 记账模式",
            "checked_at": checked_at,
        }
    try:
        proc = subprocess.run(
            [agy_bin, "usage", "--json"],
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
        if proc.returncode != 0:
            err_msg = (proc.stderr or proc.stdout or "").strip()
            return None, {
                "status": "cli_error",
                "binary": agy_bin,
                "returncode": proc.returncode,
                "message": err_msg[:300] or f"agy usage exited with {proc.returncode}",
                "checked_at": checked_at,
            }
        raw = json.loads(proc.stdout.strip())
        parsed = parse_agy_usage_json(raw)
        if not parsed:
            return None, {
                "status": "parse_empty",
                "binary": agy_bin,
                "message": "agy usage --json 未返回可解析的额度组",
                "checked_at": checked_at,
            }
        return parsed, {
            "status": "ok",
            "binary": agy_bin,
            "parsed": parsed,
            "checked_at": checked_at,
        }
    except subprocess.TimeoutExpired:
        return None, {
            "status": "timeout",
            "binary": agy_bin,
            "message": f"agy usage --json 超时 ({timeout_sec}s)",
            "checked_at": checked_at,
        }
    except Exception as exc:
        return None, {
            "status": "error",
            "binary": agy_bin,
            "message": str(exc),
            "checked_at": checked_at,
        }


def parse_countdown_minutes(text: str) -> Optional[int]:
    """Extract duration like '2h 22m', '3 hours 10 mins', '4d 5h', '2小时15分' in minutes."""
    if not text:
        return None
    normalized = text.lower()

    # Pattern 1: days + hours (e.g. 4d 5h, 4 days 5 hours, 4天5小时)
    m_dh = re.search(
        r"(\d+)\s*(?:d|day|days|天)\s*(?:(\d+)\s*(?:h|hr|hrs|hour|hours|小时|时))?",
        normalized,
    )
    if m_dh:
        days = int(m_dh.group(1))
        hours = int(m_dh.group(2) or 0)
        if days > 0 or hours > 0:
            return days * 24 * 60 + hours * 60

    # Pattern 2: hours + minutes (e.g. 2h 22m, 2 hours 15 min, 2小时22分)
    m_hm = re.search(
        r"(\d+)\s*(?:h|hr|hrs|hour|hours|小时|时)\s*(?:(\d+)\s*(?:m|min|mins|minute|minutes|分钟|分))?",
        normalized,
    )
    if m_hm:
        hours = int(m_hm.group(1))
        mins = int(m_hm.group(2) or 0)
        total = hours * 60 + mins
        if total > 0:
            return total

    # Pattern 3: minutes only (e.g. 45m, 45 mins, 45分钟)
    m_m = re.search(r"(\d+)\s*(?:m|min|mins|minute|minutes|分钟|分)\b", normalized)
    if m_m:
        mins = int(m_m.group(1))
        if mins > 0:
            return mins

    return None


def parse_quota_text(page_text: str) -> Dict[str, Any]:
    """
    Parse usage percentages and reset countdowns from visible Usage page text.
    Automatically differentiates 'remaining / left / 剩余' vs 'used / 已用'.
    """
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in page_text.splitlines() if ln.strip()]
    parsed: Dict[str, Any] = {}

    short_candidates: List[int] = []
    weekly_candidates: List[int] = []
    generic_candidates: List[int] = []
    short_reset_mins: Optional[int] = None
    weekly_reset_hours: Optional[int] = None

    short_kw = re.compile(r"(?:(?<!\d)(?<!d\s)(?<!天\s)5\s*(?:(?:h|hr|hrs|hour|hours)\b|小时)|five[- ]hour|current\s*session|session\s*limit|当前会话|短窗口)", re.I)
    weekly_kw = re.compile(r"(?:week|weekly|all\s*models|每周|周限额|周额度|周上限|7\s*day|month|monthly|每月)", re.I)
    used_kw = re.compile(r"(?:used|spent|consumed|已用|已使用|已消耗|使用率)", re.I)
    remain_kw = re.compile(r"(?:remain|remaining|left|available|剩余|可用|余量)", re.I)

    for idx, line in enumerate(lines):
        label_ctx = " ".join(lines[max(0, idx - 1) : idx + 1])
        back3 = " ".join(lines[max(0, idx - 3) : idx + 1])

        for pct_match in re.finditer(r"(\d{1,3}(?:\.\d+)?)\s*%", line):
            raw_val = float(pct_match.group(1))
            if raw_val < 0 or raw_val > 100:
                continue

            is_remain = bool(remain_kw.search(line))
            is_used = bool(used_kw.search(line))
            if not is_remain and not is_used:
                is_remain = bool(remain_kw.search(label_ctx))
                is_used = bool(used_kw.search(label_ctx))

            remain_val = _clamp_pct(100.0 - raw_val) if (is_used and not is_remain) else _clamp_pct(raw_val)

            if short_kw.search(line):
                short_candidates.append(remain_val)
            elif weekly_kw.search(line):
                weekly_candidates.append(remain_val)
            elif short_kw.search(label_ctx):
                short_candidates.append(remain_val)
            elif weekly_kw.search(label_ctx):
                weekly_candidates.append(remain_val)
            elif weekly_kw.search(back3) and not short_kw.search(label_ctx):
                weekly_candidates.append(remain_val)
            elif short_kw.search(back3):
                short_candidates.append(remain_val)
            else:
                generic_candidates.append(remain_val)

        # Countdown parsing (classify using label_ctx + duration threshold so next section heading doesn't bleed in)
        if re.search(r"(reset|refresh|renew|重置|刷新|恢复|in\s+\d)", label_ctx, re.I):
            mins = parse_countdown_minutes(line)
            if mins is not None:
                is_weekly_cd = mins >= 12 * 60 or (bool(weekly_kw.search(label_ctx)) and not bool(short_kw.search(label_ctx)))
                if is_weekly_cd:
                    if weekly_reset_hours is None:
                        weekly_reset_hours = max(1, round(mins / 60))
                else:
                    if short_reset_mins is None:
                        short_reset_mins = mins

    if short_candidates:
        parsed["shortRemain"] = short_candidates[0]
    elif generic_candidates:
        parsed["shortRemain"] = generic_candidates[0]

    if weekly_candidates:
        parsed["weeklyRemain"] = weekly_candidates[0]
    elif len(generic_candidates) >= 2:
        parsed["weeklyRemain"] = generic_candidates[1]

    if short_reset_mins is not None:
        parsed["shortResetMins"] = short_reset_mins
    if weekly_reset_hours is not None:
        parsed["weeklyResetHours"] = weekly_reset_hours

    return parsed


def run_interactive_login(profile_dir: Path = PROFILE_DIR) -> int:
    """Open visible Chromium with persistent profile so user can log into GPT, Claude, Gemini."""
    try:
        from playwright.sync_api import sync_playwright  # type: ignore
    except ImportError:
        print(
            "[ERROR] 未检测到 playwright，请先安装：\n"
            "  pip install -r requirements.txt\n"
            "  python3 -m playwright install chromium",
            file=sys.stderr,
        )
        return 1

    profile_dir.mkdir(parents=True, exist_ok=True)
    print("=" * 68)
    print("VibeQuota 首次登录初始化 (--login)")
    print(f"持久化目录: {profile_dir}")
    print("即将打开 Chromium 浏览器并加载 ChatGPT / Claude / Gemini 三个标签页。")
    print("请在浏览器中分别完成登录，确认可看到 Usage 页面后，直接关闭浏览器窗口即可。")
    print("=" * 68)

    with sync_playwright() as p:
        context = p.chromium.launch_persistent_context(
            user_data_dir=str(profile_dir),
            headless=False,
            viewport={"width": 1280, "height": 840},
            args=["--disable-blink-features=AutomationControlled"],
        )
        pages = context.pages
        first_page = pages[0] if pages else context.new_page()

        urls = list(PROVIDER_URLS.values())
        try:
            first_page.goto(urls[0], wait_until="domcontentloaded", timeout=30000)
        except Exception as exc:
            print(f"[WARN] 打开 {urls[0]} 超时或受限: {exc}")

        for url in urls[1:]:
            tab = context.new_page()
            try:
                tab.goto(url, wait_until="domcontentloaded", timeout=30000)
            except Exception as exc:
                print(f"[WARN] 打开 {url} 超时或受限: {exc}")

        print("[INFO] 浏览器已打开。完成全部登录后，请直接关闭所有浏览器窗口以保存登录态...")
        try:
            while len(context.pages) > 0:
                time.sleep(0.8)
        except KeyboardInterrupt:
            print("\n[INFO] 检测到 Ctrl+C，正在保存会话并退出...")
        finally:
            try:
                context.close()
            except Exception:
                pass

    print("[OK] 登录态已持久化保存至 browser_profile/。现在可以启动后台同步服务！")
    return 0


def scrape_providers_with_playwright(
    profile_dir: Path = PROFILE_DIR,
    timeout_ms: int = 25000,
) -> Tuple[Dict[str, Dict[str, Any]], Dict[str, Dict[str, Any]]]:
    """
    Silently visit ChatGPT / Claude / Gemini usage pages using persistent Chromium profile.
    Returns (providers_payload, provider_diagnostics).
    """
    providers_out: Dict[str, Dict[str, Any]] = {}
    diagnostics: Dict[str, Dict[str, Any]] = {}

    if not profile_dir.exists():
        for key, url in PROVIDER_URLS.items():
            diagnostics[key] = {
                "url": url,
                "status": "needs_login",
                "message": "尚未初始化 browser_profile，请先运行 --login 登录账号",
                "checked_at": utc_now_iso(),
            }
        return providers_out, diagnostics

    try:
        from playwright.sync_api import sync_playwright  # type: ignore
    except ImportError:
        for key, url in PROVIDER_URLS.items():
            diagnostics[key] = {
                "url": url,
                "status": "playwright_missing",
                "message": "未安装 playwright，跳过桌面端静默采集",
                "checked_at": utc_now_iso(),
            }
        return providers_out, diagnostics

    try:
        with sync_playwright() as p:
            context = p.chromium.launch_persistent_context(
                user_data_dir=str(profile_dir),
                headless=True,
                viewport={"width": 1280, "height": 900},
                args=["--disable-blink-features=AutomationControlled"],
            )
            page = context.pages[0] if context.pages else context.new_page()

            for key, url in PROVIDER_URLS.items():
                checked_at = utc_now_iso()
                try:
                    page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
                    page.wait_for_timeout(3500)

                    # For Gemini, try navigating to Settings -> Usage Limits if visible
                    if key == "gemini":
                        for selector in [
                            "text=Usage limits",
                            "text=Usage Limits",
                            "text=使用限额",
                            "text=用量限制",
                        ]:
                            try:
                                loc = page.locator(selector).first
                                if loc.is_visible(timeout=800):
                                    loc.click(timeout=1500)
                                    page.wait_for_timeout(1500)
                                    break
                            except Exception:
                                pass

                    body_text = page.inner_text("body")
                    parsed = parse_quota_text(body_text)
                    current_url = page.url.lower()
                    login_hint = any(
                        tok in current_url for tok in ("login", "signin", "auth", "accounts.google")
                    )

                    if parsed:
                        providers_out[key] = parsed
                        diagnostics[key] = {
                            "url": url,
                            "status": "ok",
                            "parsed": parsed,
                            "checked_at": checked_at,
                        }
                    elif login_hint:
                        diagnostics[key] = {
                            "url": url,
                            "status": "auth_required",
                            "message": "登录态可能已过期，请重新运行 --login",
                            "checked_at": checked_at,
                        }
                    else:
                        diagnostics[key] = {
                            "url": url,
                            "status": "no_metrics_found",
                            "message": "已访问页面但未匹配到百分比或倒计时文本",
                            "checked_at": checked_at,
                        }
                except Exception as exc:
                    diagnostics[key] = {
                        "url": url,
                        "status": "error",
                        "message": str(exc),
                        "checked_at": checked_at,
                    }

            context.close()
    except Exception as exc:
        for key, url in PROVIDER_URLS.items():
            if key not in diagnostics:
                diagnostics[key] = {
                    "url": url,
                    "status": "error",
                    "message": f"Playwright 启动失败: {exc}",
                    "checked_at": utc_now_iso(),
                }

    return providers_out, diagnostics


class SyncManager:
    """Thread-safe coordinator for background Playwright sync + official reset crawler."""

    def __init__(
        self,
        profile_dir: Path = PROFILE_DIR,
        live_state_path: Path = LIVE_STATE_PATH,
        crawler_status_path: Path = CRAWLER_STATUS_PATH,
        webhook_url: str = "",
        include_claude: bool = False,
        interval: int = 900,
    ) -> None:
        self.profile_dir = profile_dir
        self.live_state_path = live_state_path
        self.crawler_status_path = crawler_status_path
        self.webhook_url = webhook_url
        self.include_claude = include_claude
        self.interval = max(60, interval)
        self._lock = threading.Lock()
        self._agy_lock = threading.Lock()
        self._last_agy_cli_ts: float = 0.0
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._agy_thread: Optional[threading.Thread] = None
        self.state: Dict[str, Any] = self._load_initial_state()

    def refresh_antigravity_cli(self, force: bool = False) -> Optional[Dict[str, Any]]:
        """Query official `agy usage --json` (throttled unless force=True) and persist exact quota."""
        now_ts = time.time()
        if not force and (now_ts - self._last_agy_cli_ts) < 25:
            return self.state.get("payload", {}).get("providers", {}).get("antigravity")
        if not self._agy_lock.acquire(blocking=False):
            return self.state.get("payload", {}).get("providers", {}).get("antigravity")
        try:
            self._last_agy_cli_ts = time.time()
            parsed, diag = fetch_antigravity_cli_usage()
            payload = self.state.setdefault("payload", {})
            payload.setdefault("diagnostics", {})["antigravity_cli"] = diag
            if parsed:
                payload.setdefault("providers", {})["antigravity"] = parsed
                payload["synced_at"] = utc_now_iso()
                tmp = self.live_state_path.with_suffix(".json.tmp")
                tmp.write_text(json.dumps(self.state, ensure_ascii=False, indent=2), encoding="utf-8")
                tmp.replace(self.live_state_path)
                print(
                    f"[VibeQuota] 官方 agy CLI 同步成功: "
                    f"Gemini={parsed.get('shortRemain')}% / Claude={parsed.get('weeklyRemain')}%"
                )
            elif diag.get("status") not in ("cli_missing",):
                print(f"[WARN] agy usage --json 同步失败: {diag.get('message')}", file=sys.stderr)
            return parsed
        finally:
            self._agy_lock.release()

    def start_agy_cli_loop(self, interval: int = 60) -> None:
        if not find_agy_cli():
            return

        def _agy_worker() -> None:
            print("[VibeQuota] 检测到官方 agy CLI，已启动 60s 官方精确额度轮询...")
            self.refresh_antigravity_cli(force=True)
            while not self._stop_event.wait(max(30, interval)):
                self.refresh_antigravity_cli(force=True)

        self._agy_thread = threading.Thread(target=_agy_worker, name="VibeQuotaAgyCliLoop", daemon=True)
        self._agy_thread.start()

    def start_crawler_only_loop(self, interval: int = 1800) -> None:
        """Zero-Playwright periodic official docs reset monitor for --bridge-only mode."""

        def _crawler_worker() -> None:
            print("[VibeQuota] 启动官方政策文档爬虫后台巡检 (每 30 分钟)...")
            try:
                monitor_resets.run_once(
                    output_path=self.crawler_status_path,
                    webhook_url=self.webhook_url,
                    include_claude=self.include_claude,
                    verbose=True,
                )
            except Exception as exc:
                print(f"[WARN] 官方政策巡检异常: {exc}", file=sys.stderr)
            while not self._stop_event.wait(max(300, interval)):
                try:
                    monitor_resets.run_once(
                        output_path=self.crawler_status_path,
                        webhook_url=self.webhook_url,
                        include_claude=self.include_claude,
                        verbose=True,
                    )
                except Exception as exc:
                    print(f"[WARN] 官方政策巡检异常: {exc}", file=sys.stderr)

        threading.Thread(target=_crawler_worker, name="VibeQuotaCrawlerLoop", daemon=True).start()

    def _load_initial_state(self) -> Dict[str, Any]:
        if self.live_state_path.exists():
            try:
                data = json.loads(self.live_state_path.read_text(encoding="utf-8"))
                if isinstance(data, dict) and data.get("type") == "VIBEQUOTA_LIVE_SYNC":
                    return data
            except Exception:
                pass
        return {
            "type": "VIBEQUOTA_LIVE_SYNC",
            "payload": {
                "source": "desktop_sync_server",
                "synced_at": None,
                "providers": {},
                "diagnostics": {},
                "crawler": monitor_resets.load_previous_state(self.crawler_status_path),
            },
        }

    def run_sync_cycle(self, run_playwright: bool = True, run_crawler: bool = True) -> Dict[str, Any]:
        if not self._lock.acquire(blocking=False):
            return self.get_state()

        try:
            current_payload = dict(self.state.get("payload", {}))
            providers = dict(current_payload.get("providers", {}))
            diagnostics = dict(current_payload.get("diagnostics", {}))

            if run_playwright:
                scraped_providers, scraped_diag = scrape_providers_with_playwright(self.profile_dir)
                for k, v in scraped_providers.items():
                    merged = dict(providers.get(k, {}))
                    merged.update(v)
                    providers[k] = merged
                diagnostics.update(scraped_diag)

            crawler_data = current_payload.get("crawler") or monitor_resets.load_previous_state(
                self.crawler_status_path
            )
            if run_crawler:
                try:
                    crawler_data = monitor_resets.run_once(
                        output_path=self.crawler_status_path,
                        webhook_url=self.webhook_url,
                        include_claude=self.include_claude,
                        verbose=True,
                    )
                except Exception as exc:
                    print(f"[WARN] 官方重置爬虫执行异常: {exc}", file=sys.stderr)

            new_state: Dict[str, Any] = {
                "type": "VIBEQUOTA_LIVE_SYNC",
                "payload": {
                    "source": "desktop_sync_server",
                    "synced_at": utc_now_iso(),
                    "interval_seconds": self.interval,
                    "providers": providers,
                    "diagnostics": diagnostics,
                    "crawler": crawler_data,
                },
            }
            self.state = new_state
            self.live_state_path.write_text(
                json.dumps(new_state, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            return new_state
        finally:
            self._lock.release()

    def get_state(self) -> Dict[str, Any]:
        # Always reload live_quota_state.json from disk, while keeping official `antigravity_cli` above hook estimates
        state_copy = json.loads(json.dumps(self.state))
        mem_agy = state_copy.get("payload", {}).get("providers", {}).get("antigravity")
        if self.live_state_path.exists():
            try:
                disk_state = json.loads(self.live_state_path.read_text(encoding="utf-8"))
                if isinstance(disk_state, dict) and disk_state.get("type") == "VIBEQUOTA_LIVE_SYNC":
                    disk_providers = disk_state.get("payload", {}).get("providers", {})
                    if isinstance(disk_providers, dict):
                        target_provs = state_copy.setdefault("payload", {}).setdefault("providers", {})
                        for k, v in disk_providers.items():
                            if (
                                k == "antigravity"
                                and isinstance(mem_agy, dict)
                                and mem_agy.get("source") == "antigravity_cli"
                                and isinstance(v, dict)
                                and v.get("source") != "antigravity_cli"
                            ):
                                continue
                            target_provs[k] = v
                    if disk_state.get("payload", {}).get("synced_at"):
                        state_copy["payload"]["synced_at"] = disk_state["payload"]["synced_at"]
            except Exception:
                pass
        if self.crawler_status_path.exists():
            try:
                state_copy["payload"]["crawler"] = json.loads(
                    self.crawler_status_path.read_text(encoding="utf-8")
                )
            except Exception:
                pass
        return state_copy

    def start_background_loop(self, initial_sync: bool = True) -> None:
        def _worker() -> None:
            if initial_sync:
                print("[VibeQuota] 后台守护线程启动，执行首次采集与官方政策巡检...")
                self.run_sync_cycle(run_playwright=True, run_crawler=True)
            while not self._stop_event.wait(self.interval):
                print(f"[VibeQuota] 执行定时后台巡检 ({utc_now_iso()})...")
                self.run_sync_cycle(run_playwright=True, run_crawler=True)

        self._thread = threading.Thread(target=_worker, name="VibeQuotaSyncLoop", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()


def make_handler(manager: SyncManager):
    class VibeQuotaRequestHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            # Keep console logs clean and readable
            sys.stdout.write(f"[HTTP] {self.address_string()} - {format % args}\n")

        def _send_json(self, data: Any, status: int = 200) -> None:
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _send_bytes(self, content: bytes, content_type: str, status: int = 200) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)

        def _read_json_body(self) -> Dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0") or 0)
            if length <= 0:
                return {}
            raw = self.rfile.read(length)
            try:
                parsed = json.loads(raw.decode("utf-8"))
                return parsed if isinstance(parsed, dict) else {}
            except Exception:
                return {}

        def do_OPTIONS(self) -> None:
            self.send_response(HTTPStatus.NO_CONTENT)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.end_headers()

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path

            if path in ("/", "/index.html"):
                if not INDEX_HTML_PATH.exists():
                    self._send_bytes(b"index.html not found", "text/plain; charset=utf-8", 404)
                    return
                html = INDEX_HTML_PATH.read_text(encoding="utf-8")
                if "</body>" in html:
                    html = html.replace("</body>", f"{BRIDGE_INJECT_SCRIPT}\n</body>", 1)
                else:
                    html += BRIDGE_INJECT_SCRIPT
                self._send_bytes(html.encode("utf-8"), "text/html; charset=utf-8", 200)
                return

            if path == "/api/live-sync":
                self._send_json(manager.get_state(), 200)
                return

            if path == "/api/health":
                self._send_json(
                    {
                        "status": "ok",
                        "profile_initialized": PROFILE_DIR.exists(),
                        "server_time": utc_now_iso(),
                    },
                    200,
                )
                return

            if path == "/crawler_status.json":
                data = monitor_resets.load_previous_state(CRAWLER_STATUS_PATH)
                self._send_json(data, 200)
                return

            if path == "/live_quota_state.json":
                self._send_json(manager.get_state(), 200)
                return

            if path == "/monitor_resets.py":
                py_path = BASE_DIR / "monitor_resets.py"
                if py_path.exists():
                    self._send_bytes(py_path.read_bytes(), "text/x-python; charset=utf-8", 200)
                else:
                    self._send_bytes(b"Not found", "text/plain; charset=utf-8", 404)
                return

            self._send_json({"error": "Not found", "path": path}, 404)

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            body = self._read_json_body()

            if path == "/api/trigger-sync":
                run_pw = bool(body.get("playwright", True))
                run_cr = bool(body.get("crawler", True))
                manager.refresh_antigravity_cli(force=True)
                state = manager.run_sync_cycle(run_playwright=run_pw, run_crawler=run_cr)
                self._send_json(state, 200)
                return

            if path == "/api/refresh-agy":
                threading.Thread(
                    target=manager.refresh_antigravity_cli,
                    kwargs={"force": True},
                    daemon=True,
                ).start()
                self._send_json({"ok": True, "queued": True, "cli": bool(find_agy_cli())}, 202)
                return

            if path == "/api/crawler/run":
                webhook = str(body.get("webhook", "") or manager.webhook_url).strip()
                keywords = body.get("keywords")
                if not isinstance(keywords, list):
                    keywords = None
                target_ids = body.get("target_ids")
                if not isinstance(target_ids, list) or len(target_ids) == 0:
                    target_ids = None
                include_claude = bool(body.get("include_claude", manager.include_claude))
                result = monitor_resets.run_once(
                    output_path=CRAWLER_STATUS_PATH,
                    webhook_url=webhook,
                    keywords=keywords,
                    include_claude=include_claude,
                    target_ids=target_ids,
                    verbose=True,
                )
                self._send_json(result, 200)
                return

            if path == "/api/crawler/test-webhook":
                webhook = str(body.get("webhook", "") or manager.webhook_url).strip()
                if not webhook:
                    self._send_json({"ok": False, "detail": "请先填写 Webhook 地址"}, 400)
                    return
                ok, detail = monitor_resets.send_webhook(
                    webhook,
                    "VibeQuota 看板 Webhook 测试",
                    [f"发送时间 (UTC): {utc_now_iso()}", "本地同步服务已成功联通您的告警通道。"],
                )
                self._send_json({"ok": ok, "detail": detail}, 200 if ok else 502)
                return

            self._send_json({"error": "Not found", "path": path}, 404)

    return VibeQuotaRequestHandler


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="VibeQuota Desktop 全自动后台同步服务与本地看板服务器"
    )
    parser.add_argument(
        "--login",
        action="store_true",
        help="启动可见 Chromium 完成 ChatGPT / Claude / Gemini 首次登录并保存 browser_profile/",
    )
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="本地看板绑定地址 (默认: 127.0.0.1)",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=8787,
        help="本地看板端口 (默认: 8787)",
    )
    parser.add_argument(
        "--interval",
        type=int,
        default=900,
        help="后台静默采集与官方爬虫巡检间隔秒数 (默认: 900)",
    )
    parser.add_argument(
        "--webhook",
        default="",
        help="官方重置变动 Webhook 推送地址 (也支持环境变量 VIBEQUOTA_WEBHOOK_URL)",
    )
    parser.add_argument(
        "--include-claude",
        action="store_true",
        help="巡检官方说明页时包含 Anthropic Claude 官方文档",
    )
    parser.add_argument(
        "--bridge-only",
        action="store_true",
        help="纯轻量桥接模式（零 Playwright 依赖，仅在 127.0.0.1:8787 暴露 Antigravity Hook 与本地状态供插件拉取）",
    )
    parser.add_argument(
        "--no-initial-sync",
        action="store_true",
        help="启动服务器时不立即执行首次后台采集（仅等待定时周期或手动触发）",
    )
    parser.add_argument(
        "--open",
        action="store_true",
        help="启动后自动在系统默认浏览器中打开看板",
    )
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)

    if args.login:
        return run_interactive_login(PROFILE_DIR)

    webhook = args.webhook.strip() or os.environ.get("VIBEQUOTA_WEBHOOK_URL", "").strip()
    manager = SyncManager(
        profile_dir=PROFILE_DIR,
        live_state_path=LIVE_STATE_PATH,
        crawler_status_path=CRAWLER_STATUS_PATH,
        webhook_url=webhook,
        include_claude=args.include_claude,
        interval=args.interval,
    )
    if not args.bridge_only:
        manager.start_background_loop(initial_sync=not args.no_initial_sync)
    else:
        manager.start_crawler_only_loop(interval=1800)
    manager.start_agy_cli_loop(interval=60)

    server = ThreadingHTTPServer((args.host, args.port), make_handler(manager))
    url = f"http://{args.host}:{args.port}/"
    print("=" * 68)
    agy_mode = " + 官方 agy CLI 精确同步 (60s)" if find_agy_cli() else ""
    mode_label = (f"轻量桥接模式 (--bridge-only){agy_mode}") if args.bridge_only else f"后台巡检间隔: {manager.interval}s{agy_mode}"
    print(f"VibeQuota 本地看板与同步服务已启动: {url}")
    print(f"{mode_label} | 状态文件: {LIVE_STATE_PATH.name}")
    print("按 Ctrl+C 停止服务。")
    print("=" * 68)

    if args.open:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[VibeQuota] 正在停止服务...")
    finally:
        manager.stop()
        server.server_close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
