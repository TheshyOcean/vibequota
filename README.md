# VibeQuota

> 多 Agent 实时额度图谱与官方重置监控系统 — 覆盖 **OpenAI (GPT / Codex)**、**Anthropic (Claude / Code)** 与 **Google (Gemini Apps / AI Studio API)**。

🌐 **在线看板**：[https://theshyocean.github.io/vibequota/](https://theshyocean.github.io/vibequota/)

---

## 核心特性

- **统一额度图谱（Plate 01 · Overview）**
  - 实时追踪三家 5 小时滑动窗口、周期总额度与 **Gemini API `00:00 PT`** 太平洋时间午夜清零倒计时，自动推荐当前有效余量最高的主力 Agent。
  - **实验室刻度试管注水动效图（Figure 01）**：6 支 U 型玻璃刻度试管实时模拟倾倒注水、飞溅微滴、上升微气泡与阻尼液面晃动（支持「剩余比例 / 已用比例」切换与一键重演倾倒）。
  - **Canvas 2D 数据驱动动效图谱**：内置 `PLATE 01 EASING CAM (s = ease(t))`、`PLATE 02 PIN FIELD (delay = d × Δt)`、`PLATE 08 FIELD PLOTTER (v = field(x, y))` 与校准弹窗内的 `PLATE 15 PARAMETER GEAR` 参数齿轮，支持顶栏一键切换「动效开启 / 静帧模式」及「米白图纸 / 近黑橄榄暗色境」。
- **官方重置爬虫控制台（Plate 02 · Reset Monitor）**
  - [monitor_resets.py](monitor_resets.py) 监控 OpenAI 与 Google（可选扩展 Claude）官方额度/重置说明页，计算 SHA-256 指纹并在变动时通过飞书 / 钉钉 / Discord / Slack Webhook 推送告警。
- **零密码真实数据自动校准（Plate 03 · Deploy & Sync）**
  - **方案 A（Desktop 后台同步服务）**：[desktop_sync_server.py](desktop_sync_server.py) 基于 Playwright 持久化 `browser_profile/` 定时静默采集三家 Usage 页，并在 `http://127.0.0.1:8787/` 自动注入 30 秒校准桥接。
  - **方案 B（Chrome Manifest V3 插件）**：[chrome_extension/](chrome_extension/) 复用日常浏览器登录态，自动采集并实时桥接同步至在线 GitHub Pages 或本地看板。

---

## 快速上手

### 1. 直接在线使用 + Chrome 插件同步（推荐）

1. 访问在线看板：[https://theshyocean.github.io/vibequota/](https://theshyocean.github.io/vibequota/)
2. 打开 Chrome `chrome://extensions` → 开启 **开发者模式** → **加载未打包的扩展程序** → 选择本仓库的 `chrome_extension/` 目录。
3. 点击插件图标 → **「一键打开三家 Usage 页采集」**，回到在线看板刷新即可自动同步真实余量与倒计时。

### 2. 本机全自动后台服务（Playwright）

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python3 -m playwright install chromium

# 首次登录三家账号（登录态仅存于本地 browser_profile/，不会上传）
python3 desktop_sync_server.py --login

# 启动本地看板 + 后台每 15 分钟自动巡检
python3 desktop_sync_server.py --open
```

macOS 也可直接运行 `./start_mac.command`，Windows 双击 `start_win.bat`。

### 3. 仅运行官方重置政策爬虫（适合 Cron / GitHub Actions）

```bash
python3 monitor_resets.py --loop --interval 900 --webhook "YOUR_WEBHOOK_URL"
```

---

## 目录结构

```text
vibequota/
├── index.html                  # 单文件响应式前端看板（纯 HTML/CSS/Canvas 2D）
├── monitor_resets.py           # 独立官方重置政策爬虫（SHA-256 指纹 + Webhook）
├── desktop_sync_server.py      # Playwright 持久化后台同步与本地服务器
├── requirements.txt            # Python 依赖
├── start_mac.command           # macOS 一键启动脚本
├── start_win.bat               # Windows 一键启动脚本
└── chrome_extension/           # Chrome Manifest V3 自动采集插件
```
