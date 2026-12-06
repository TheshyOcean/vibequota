#!/usr/bin/env python3
"""
VibeQuota — 官方额度与重置政策独立爬虫 (monitor_resets.py)

监控 OpenAI (GPT / Codex)、Google (Gemini Apps / AI Studio API) 及可选 Anthropic (Claude)
官方说明页，提取正文并计算 SHA-256 前 16 位指纹，检测变动与关键词命中并通过 Webhook 推送。

用法示例:
    python3 monitor_resets.py
    python3 monitor_resets.py --loop --interval 900 --webhook https://...
    python3 monitor_resets.py --include-claude --test-webhook
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Dict, List, Optional

try:
    import requests  # type: ignore
except ImportError:
    requests = None

try:
    from bs4 import BeautifulSoup  # type: ignore
except ImportError:
    BeautifulSoup = None


BASE_DIR = Path(__file__).resolve().parent
DEFAULT_OUTPUT_PATH = BASE_DIR / "crawler_status.json"

DEFAULT_KEYWORDS: List[str] = [
    "global reset",
    "全局重置",
    "banked reset",
    "预存重置",
    "midnight Pacific",
    "5 hours",
    "instant reset",
    "Reset for free",
]

DEFAULT_TARGETS: List[Dict[str, Any]] = [
    {
        "id": "openai-codex-resets",
        "provider": "GPT / Codex",
        "name": "OpenAI Codex 重置说明 (中文)",
        "url": "https://help.openai.com/zh-hans-cn/articles/20001498-how-resets-work-in-codex",
        "default_enabled": True,
    },
    {
        "id": "openai-paid-resets",
        "provider": "GPT / Codex",
        "name": "OpenAI 付费即时与每周重置说明",
        "url": "https://help.openai.com/en/articles/20001507-paid-weekly-work-and-codex-rate-limit-resets",
        "default_enabled": True,
    },
    {
        "id": "google-gemini-apps-limits",
        "provider": "Gemini / API",
        "name": "Google Gemini Apps 额度与限制",
        "url": "https://support.google.com/gemini/answer/16275805?hl=en",
        "default_enabled": True,
    },
    {
        "id": "google-gemini-api-limits",
        "provider": "Gemini / API",
        "name": "Google AI Studio Gemini API 速率限制",
        "url": "https://ai.google.dev/gemini-api/docs/rate-limits.md.txt",
        "default_enabled": True,
    },
    {
        "id": "xai-grok-limits",
        "provider": "Grok / xAI",
        "name": "xAI Grok 模型与速率限制说明",
        "url": "https://docs.x.ai/docs/models",
        "default_enabled": True,
    },
    {
        "id": "antigravity-changelog",
        "provider": "Antigravity",
        "name": "Google Antigravity 官方更新与额度公告",
        "url": "https://antigravity.google/docs/changelog",
        "default_enabled": True,
    },
    {
        "id": "x-help-grok",
        "provider": "Grok / xAI",
        "name": "X / Grok 使用限额与套餐说明",
        "url": "https://help.x.com/en/using-x/about-grok",
        "default_enabled": False,
    },
]

REQUEST_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36 VibeQuotaBot/1.0"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
}


class _FallbackTextExtractor(HTMLParser):
    """Lightweight stdlib HTML-to-text extractor when BeautifulSoup is unavailable."""

    def __init__(self) -> None:
        super().__init__()
        self._skip_depth = 0
        self._skip_tags = {"script", "style", "noscript", "svg", "template"}
        self._chunks: List[str] = []

    def handle_starttag(self, tag: str, attrs: Any) -> None:
        if tag.lower() in self._skip_tags:
            self._skip_depth += 1

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() in self._skip_tags and self._skip_depth > 0:
            self._skip_depth -= 1

    def handle_data(self, data: str) -> None:
        if self._skip_depth == 0 and data.strip():
            self._chunks.append(data)

    def get_text(self) -> str:
        return " ".join(self._chunks)


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def clean_html_text(html: str) -> str:
    """Strip scripts/styles and normalize whitespace for deterministic SHA-256 hashing."""
    if BeautifulSoup is not None:
        soup = BeautifulSoup(html, "html.parser")
        for tag in soup(["script", "style", "noscript", "svg", "template"]):
            tag.decompose()
        raw_text = soup.get_text(separator=" ")
    else:
        parser = _FallbackTextExtractor()
        parser.feed(html)
        raw_text = parser.get_text()
    return re.sub(r"\s+", " ", raw_text).strip()


def compute_fingerprint(clean_text: str) -> str:
    """Compute first 16 hex chars of SHA-256 over normalized page text."""
    return hashlib.sha256(clean_text.encode("utf-8")).hexdigest()[:16]


def match_keywords(clean_text: str, keywords: List[str]) -> List[str]:
    lower_text = clean_text.lower()
    matched: List[str] = []
    for kw in keywords:
        token = kw.strip()
        if token and token.lower() in lower_text:
            matched.append(token)
    return matched


def _build_ssl_context() -> ssl.SSLContext:
    """Resolve a working root CA bundle on macOS/Linux (fixes Python.org missing certifi issue)."""
    try:
        import certifi  # type: ignore
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        pass
    for cafile in ("/etc/ssl/cert.pem", "/private/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt"):
        if Path(cafile).exists():
            try:
                return ssl.create_default_context(cafile=cafile)
            except Exception:
                pass
    return ssl.create_default_context()


def _fetch_via_curl(url: str, timeout: int = 20) -> tuple[int, str, Optional[str]]:
    curl_bin = shutil.which("curl")
    if not curl_bin:
        return 0, "", "curl not available"
    marker = "__VIBEQUOTA_HTTP_CODE__:"
    try:
        proc = subprocess.run(
            [
                curl_bin,
                "-sS",
                "-L",
                "--max-time",
                str(timeout),
                "-H",
                f"User-Agent: {REQUEST_HEADERS['User-Agent']}",
                "-H",
                f"Accept: {REQUEST_HEADERS['Accept']}",
                "-H",
                f"Accept-Language: {REQUEST_HEADERS['Accept-Language']}",
                "-w",
                f"\n{marker}%{{http_code}}",
                url,
            ],
            capture_output=True,
            text=True,
            timeout=timeout + 5,
            check=False,
        )
        out = proc.stdout or ""
        if marker in out:
            body, code_str = out.rsplit(marker, 1)
            code = int(code_str.strip() or 0)
            if 200 <= code < 400:
                return code, body, None
            return code, body, f"HTTP {code}"
        err = (proc.stderr or "").strip() or f"curl exited {proc.returncode}"
        return 0, "", err
    except Exception as exc:
        return 0, "", str(exc)


def fetch_url(url: str, timeout: int = 20) -> tuple[int, str, Optional[str]]:
    """Fetch a URL and return (http_status, body_text, error_message)."""
    if requests is not None:
        try:
            resp = requests.get(url, headers=REQUEST_HEADERS, timeout=timeout)
            if 200 <= resp.status_code < 400:
                return resp.status_code, resp.text, None
        except Exception:
            pass

    req = urllib.request.Request(url, headers=REQUEST_HEADERS)
    ssl_ctx = _build_ssl_context()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ssl_ctx) as resp:
            status = getattr(resp, "status", 200)
            charset = resp.headers.get_content_charset() or "utf-8"
            body = resp.read().decode(charset, errors="replace")
            return int(status), body, None
    except urllib.error.HTTPError as exc:
        # Try native curl fallback if server returned 403/5xx (e.g. TLS fingerprint check)
        c_status, c_body, c_err = _fetch_via_curl(url, timeout=timeout)
        if c_err is None and 200 <= c_status < 400:
            return c_status, c_body, None
        try:
            body = exc.read().decode("utf-8", errors="replace")
        except Exception:
            body = ""
        return int(exc.code), body, f"HTTP {exc.code}: {exc.reason}"
    except Exception as exc:
        c_status, c_body, c_err = _fetch_via_curl(url, timeout=timeout)
        if c_err is None and 200 <= c_status < 400:
            return c_status, c_body, None
        return 0, "", str(exc)


def load_previous_state(path: Path) -> Dict[str, Any]:
    if not path.exists():
        return {"targets": [], "alerts": []}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {"targets": [], "alerts": []}


def build_webhook_payload(webhook_url: str, title: str, lines: List[str], alerts: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Format payload for Feishu, DingTalk, Discord, Slack, or generic JSON webhooks."""
    summary_text = f"[{title}]\n" + "\n".join(lines)
    url_lower = webhook_url.lower()

    if "open.feishu.cn" in url_lower or "larksuite.com" in url_lower:
        return {
            "msg_type": "text",
            "content": {"text": summary_text},
        }
    if "oapi.dingtalk.com" in url_lower:
        return {
            "msgtype": "text",
            "text": {"content": summary_text},
        }
    if "discord.com/api/webhooks" in url_lower or "discordapp.com/api/webhooks" in url_lower:
        return {
            "content": summary_text,
        }
    if "hooks.slack.com" in url_lower:
        return {
            "text": summary_text,
        }
    return {
        "event": "vibequota_reset_alert",
        "title": title,
        "text": summary_text,
        "generated_at": utc_now_iso(),
        "alerts": alerts,
    }


def send_webhook(webhook_url: str, title: str, lines: List[str], alerts: Optional[List[Dict[str, Any]]] = None, timeout: int = 12) -> tuple[bool, str]:
    if not webhook_url:
        return False, "No webhook URL configured"

    payload = build_webhook_payload(webhook_url, title, lines, alerts or [])
    body_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")

    if requests is not None:
        try:
            resp = requests.post(
                webhook_url,
                data=body_bytes,
                headers={"Content-Type": "application/json; charset=utf-8"},
                timeout=timeout,
            )
            ok = 200 <= resp.status_code < 300
            return ok, f"HTTP {resp.status_code}"
        except Exception as exc:
            return False, str(exc)

    req = urllib.request.Request(
        webhook_url,
        data=body_bytes,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_build_ssl_context()) as resp:
            status = getattr(resp, "status", 200)
            return 200 <= int(status) < 300, f"HTTP {status}"
    except Exception as exc:
        return False, str(exc)


def select_targets(include_claude: bool = False, target_ids: Optional[List[str]] = None) -> List[Dict[str, Any]]:
    if target_ids:
        wanted = set(target_ids)
        return [t for t in DEFAULT_TARGETS if t["id"] in wanted]
    return [t for t in DEFAULT_TARGETS if t.get("default_enabled") or include_claude]


def run_once(
    output_path: Path | str = DEFAULT_OUTPUT_PATH,
    webhook_url: Optional[str] = None,
    keywords: Optional[List[str]] = None,
    include_claude: bool = False,
    target_ids: Optional[List[str]] = None,
    timeout: int = 20,
    verbose: bool = True,
) -> Dict[str, Any]:
    """Run one complete crawl pass, persist crawler_status.json, and send webhook alerts on changes."""
    out_path = Path(output_path)
    kw_list = keywords if keywords is not None else list(DEFAULT_KEYWORDS)
    hook = webhook_url if webhook_url is not None else os.environ.get("VIBEQUOTA_WEBHOOK_URL", "").strip()

    prev_state = load_previous_state(out_path)
    prev_by_id: Dict[str, Dict[str, Any]] = {
        item["id"]: item
        for item in prev_state.get("targets", [])
        if isinstance(item, dict) and "id" in item
    }
    existing_alerts: List[Dict[str, Any]] = [
        a for a in prev_state.get("alerts", []) if isinstance(a, dict)
    ]

    targets = select_targets(include_claude=include_claude, target_ids=target_ids)
    now_iso = utc_now_iso()
    results: List[Dict[str, Any]] = []
    new_alerts: List[Dict[str, Any]] = []

    for target in targets:
        checked_at = utc_now_iso()
        http_status, html, error_msg = fetch_url(target["url"], timeout=timeout)
        prev_record = prev_by_id.get(target["id"], {})
        prev_hash = prev_record.get("hash", "")

        if error_msg or http_status == 0 or http_status >= 400 or not html:
            record: Dict[str, Any] = {
                "id": target["id"],
                "provider": target["provider"],
                "name": target["name"],
                "url": target["url"],
                "http_status": http_status,
                "hash": prev_hash,
                "matched_keywords": prev_record.get("matched_keywords", []),
                "status": "error",
                "changed": False,
                "checked_at": checked_at,
                "error": error_msg or f"HTTP {http_status}",
            }
            results.append(record)
            if verbose:
                print(f"[WARN] {target['id']} -> {record['error']}", file=sys.stderr)
            continue

        clean_text = clean_html_text(html)
        new_hash = compute_fingerprint(clean_text)
        matched = match_keywords(clean_text, kw_list)
        changed = bool(prev_hash and prev_hash != new_hash)

        record = {
            "id": target["id"],
            "provider": target["provider"],
            "name": target["name"],
            "url": target["url"],
            "http_status": http_status,
            "hash": new_hash,
            "matched_keywords": matched,
            "status": "changed" if changed else "ok",
            "changed": changed,
            "checked_at": checked_at,
        }
        if changed:
            record["previous_hash"] = prev_hash
            alert = {
                "id": f"alert-{target['id']}-{int(time.time())}",
                "target_id": target["id"],
                "provider": target["provider"],
                "name": target["name"],
                "url": target["url"],
                "previous_hash": prev_hash,
                "new_hash": new_hash,
                "matched_keywords": matched,
                "detected_at": checked_at,
                "message": (
                    f"{target['name']} 页面内容发生变动 ({prev_hash} -> {new_hash})"
                    + (f"；命中关键词: {', '.join(matched)}" if matched else "")
                ),
            }
            new_alerts.append(alert)

        results.append(record)
        if verbose:
            flag = "CHANGED!" if changed else "OK"
            print(
                f"[{flag}] {target['id']} | HTTP {http_status} | hash={new_hash} | "
                f"keywords={len(matched)}"
            )

    combined_alerts = (new_alerts + existing_alerts)[:50]
    output_payload: Dict[str, Any] = {
        "generated_at": now_iso,
        "keywords": kw_list,
        "targets": results,
        "alerts": combined_alerts,
    }

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(output_payload, ensure_ascii=False, indent=2), encoding="utf-8")

    if new_alerts and hook:
        lines = [
            f"- {a['provider']} · {a['name']}: {a['previous_hash']} -> {a['new_hash']} "
            f"(关键词: {', '.join(a['matched_keywords']) or '无'}) | {a['url']}"
            for a in new_alerts
        ]
        ok, detail = send_webhook(hook, "VibeQuota 官方重置/额度说明变动告警", lines, alerts=new_alerts)
        if verbose:
            print(f"[WEBHOOK] {'SENT' if ok else 'FAILED'} ({detail})")

    return output_payload


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="VibeQuota 官方额度与重置说明页监控爬虫 (SHA-256 指纹 + Webhook)"
    )
    parser.add_argument(
        "--output",
        default=str(DEFAULT_OUTPUT_PATH),
        help="输出状态文件路径 (默认: crawler_status.json)",
    )
    parser.add_argument(
        "--webhook",
        default="",
        help="告警 Webhook 地址（飞书/钉钉/Discord/Slack，也可通过 VIBEQUOTA_WEBHOOK_URL 环境变量配置）",
    )
    parser.add_argument(
        "--keywords",
        default="",
        help="自定义关键词，以英文逗号分隔",
    )
    parser.add_argument(
        "--include-claude",
        action="store_true",
        help="同时监控 Anthropic Claude 官方重置说明页",
    )
    parser.add_argument(
        "--loop",
        action="store_true",
        help="持续循环巡检模式",
    )
    parser.add_argument(
        "--interval",
        type=int,
        default=900,
        help="循环巡检间隔秒数 (默认: 900 秒 = 15 分钟)",
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=20,
        help="单次 HTTP 请求超时秒数 (默认: 20)",
    )
    parser.add_argument(
        "--test-webhook",
        action="store_true",
        help="向配置的 Webhook 发送一条测试消息并退出",
    )
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    hook = args.webhook.strip() or os.environ.get("VIBEQUOTA_WEBHOOK_URL", "").strip()

    if args.test_webhook:
        if not hook:
            print("错误: 请通过 --webhook 或环境变量 VIBEQUOTA_WEBHOOK_URL 指定 Webhook 地址。", file=sys.stderr)
            return 2
        ok, detail = send_webhook(
            hook,
            "VibeQuota Webhook 连通性测试",
            [f"测试时间 (UTC): {utc_now_iso()}", "如果您看到此消息，说明 VibeQuota 官方重置告警推送配置成功。"],
        )
        print(f"Webhook 测试结果: {'成功' if ok else '失败'} ({detail})")
        return 0 if ok else 1

    keywords = (
        [k.strip() for k in args.keywords.split(",") if k.strip()]
        if args.keywords.strip()
        else list(DEFAULT_KEYWORDS)
    )

    if not args.loop:
        run_once(
            output_path=args.output,
            webhook_url=hook,
            keywords=keywords,
            include_claude=args.include_claude,
            timeout=args.timeout,
            verbose=True,
        )
        return 0

    interval = max(60, args.interval)
    print(f"[VibeQuota] 启动持续巡检模式，每 {interval} 秒执行一次...")
    while True:
        try:
            run_once(
                output_path=args.output,
                webhook_url=hook,
                keywords=keywords,
                include_claude=args.include_claude,
                timeout=args.timeout,
                verbose=True,
            )
        except KeyboardInterrupt:
            print("\n[VibeQuota] 已手动停止巡检。")
            return 0
        except Exception as exc:
            print(f"[ERROR] 巡检异常: {exc}", file=sys.stderr)
        try:
            time.sleep(interval)
        except KeyboardInterrupt:
            print("\n[VibeQuota] 已手动停止巡检。")
            return 0


if __name__ == "__main__":
    raise SystemExit(main())
