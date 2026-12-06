#!/usr/bin/env python3
"""
VibeQuota — macOS 原生 Apple Vision 截图 OCR 自动校准小工具 (ocr_sync.py)

零外部依赖（无需 pip install）：直接调用 macOS 内置 Swift + Vision.framework，
读取你剪贴板里的最新截图（⌃ + ⌘ + ⇧ + 4 框选反重力/Gemini 额度面板），
自动识别其中的 Gemini 池 %、Claude 池 % 与重置倒计时，写入 live_quota_state.json
并将标准 VIBEQUOTA_LIVE_SYNC JSON 自动复制到剪贴板。

用法:
    1. 在 Antigravity (反重力) 或 Gemini 界面按 ⌃ + ⌘ + ⇧ + 4 框选额度区域（截图进剪贴板）
    2. 运行: python3 ocr_sync.py --provider antigravity   (或 --provider gemini / --watch)
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional

BASE_DIR = Path(__file__).resolve().parent
LIVE_STATE_PATH = BASE_DIR / "live_quota_state.json"

SWIFT_OCR_SCRIPT = r"""
import AppKit
import Vision
import Foundation

let pb = NSPasteboard.general
guard let imgData = pb.data(forType: .png) ?? pb.data(forType: .tiff),
      let nsImg = NSImage(data: imgData),
      let cgImg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    fputs("NO_IMAGE_IN_CLIPBOARD\n", stderr)
    exit(2)
}

let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.recognitionLanguages = ["zh-Hans", "en-US"]
req.usesLanguageCorrection = true

let handler = VNImageRequestHandler(cgImage: cgImg, options: [:])
do {
    try handler.perform([req])
    let lines = (req.results ?? []).compactMap { $0.topCandidates(1).first?.string }
    print(lines.joined(separator: "\n"))
} catch {
    fputs("OCR_ERROR: \(error)\n", stderr)
    exit(3)
}
"""


def run_macos_clipboard_ocr() -> tuple[bool, str]:
    """Read image from macOS clipboard and OCR it using native Apple Vision."""
    proc = subprocess.run(
        ["swift", "-"],
        input=SWIFT_OCR_SCRIPT,
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0:
        return False, (proc.stderr or proc.stdout).strip()
    return True, proc.stdout.strip()


def clamp_pct(v: float) -> int:
    return max(0, min(100, int(round(v))))


def parse_ocr_quota(text: str, provider: str) -> Dict[str, Any]:
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in text.splitlines() if ln.strip()]
    joined = "\n".join(lines)
    used_kw = re.compile(r"(?:used|已用|已消耗)", re.I)
    remain_kw = re.compile(r"(?:remain|remaining|left|剩余|可用)", re.I)

    def to_remain(val: int, ctx: str) -> int:
        if used_kw.search(ctx) and not remain_kw.search(ctx):
            return clamp_pct(100 - val)
        return clamp_pct(val)

    parsed: Dict[str, Any] = {}

    if provider == "antigravity":
        gem_m = re.search(r"gemini[^%\n]{0,36}?(\d{1,3})\s*%", joined, re.I)
        cld_m = re.search(r"claude[^%\n]{0,36}?(\d{1,3})\s*%", joined, re.I)
        if gem_m:
            parsed["shortRemain"] = to_remain(int(gem_m.group(1)), gem_m.group(0))
        if cld_m:
            parsed["weeklyRemain"] = to_remain(int(cld_m.group(1)), cld_m.group(0))

    if "shortRemain" not in parsed and "weeklyRemain" not in parsed:
        pcts = [int(m.group(1)) for m in re.finditer(r"(\d{1,3})\s*%", joined) if 0 <= int(m.group(1)) <= 100]
        if pcts:
            parsed["shortRemain"] = to_remain(pcts[0], joined)
        if len(pcts) >= 2:
            parsed["weeklyRemain"] = to_remain(pcts[1], joined)

    dh = re.search(r"(\d+)\s*(?:d|day|days|天)", joined, re.I)
    if dh:
        parsed["weeklyResetHours"] = max(1, int(dh.group(1)) * 24)
    hm = re.search(r"(\d+)\s*(?:h|hr|hour|小时)\s*(?:(\d+)\s*(?:m|min|分))?", joined, re.I)
    if hm:
        parsed["shortResetMins"] = max(1, int(hm.group(1)) * 60 + int(hm.group(2) or 0))

    return parsed


def update_live_state(provider: str, metrics: Dict[str, Any]) -> Dict[str, Any]:
    now_iso = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    state: Dict[str, Any] = {
        "type": "VIBEQUOTA_LIVE_SYNC",
        "payload": {"source": "macos_vision_ocr", "synced_at": now_iso, "providers": {}},
    }
    if LIVE_STATE_PATH.exists():
        try:
            loaded = json.loads(LIVE_STATE_PATH.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and loaded.get("type") == "VIBEQUOTA_LIVE_SYNC":
                state = loaded
        except Exception:
            pass

    state.setdefault("payload", {}).setdefault("providers", {})
    prev_p = dict(state["payload"]["providers"].get(provider, {}))
    prev_p.update(metrics)
    state["payload"]["providers"][provider] = prev_p
    state["payload"]["synced_at"] = now_iso
    LIVE_STATE_PATH.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    return state


def main() -> int:
    parser = argparse.ArgumentParser(description="VibeQuota macOS 剪贴板截图 Vision OCR 校准工具")
    parser.add_argument(
        "--provider",
        choices=["antigravity", "gemini", "gpt", "grok"],
        default="antigravity",
        help="目标平台 (默认: antigravity)",
    )
    parser.add_argument(
        "--copy-json",
        action="store_true",
        help="识别成功后将 VIBEQUOTA_LIVE_SYNC JSON 写回剪贴板，方便直接粘贴进线上看板导入",
    )
    args = parser.parse_args()

    ok, ocr_text = run_macos_clipboard_ocr()
    if not ok:
        if "NO_IMAGE_IN_CLIPBOARD" in ocr_text:
            print("剪贴板中没有图片。请先按 ⌃ + ⌘ + ⇧ + 4 框选额度区域截图到剪贴板，再运行本脚本。")
            return 2
        print(f"OCR 识别失败: {ocr_text}", file=sys.stderr)
        return 1

    print("--- Apple Vision OCR 原文 ---")
    print(ocr_text)
    print("----------------------------")

    metrics = parse_ocr_quota(ocr_text, args.provider)
    if not metrics:
        print("未能从截图文字中提取到百分比，请确认截图中包含 XX% 数字。")
        return 1

    state = update_live_state(args.provider, metrics)
    print(f"[OK] 已识别 {args.provider}: {metrics}")
    print(f"[OK] 已同步写入: {LIVE_STATE_PATH}")

    if args.copy_json:
        out_json = json.dumps(
            {
                "type": "VIBEQUOTA_LIVE_SYNC",
                "payload": {
                    "source": "macos_vision_ocr",
                    "synced_at": state["payload"]["synced_at"],
                    "providers": {args.provider: metrics},
                },
            },
            ensure_ascii=False,
            indent=2,
        )
        subprocess.run(["pbcopy"], input=out_json, text=True)
        print("[OK] 已将同步 JSON 复制到剪贴板，直接粘贴进看板「03 爬虫脚本与同步」即可导入！")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
