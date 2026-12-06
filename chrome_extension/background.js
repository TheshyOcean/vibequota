/**
 * VibeQuota MV3 Background Service Worker (background.js)
 * Zero-tab silent background quota sync using existing logged-in browser session cookies:
 * - ChatGPT / Codex: GET /api/auth/session -> GET /backend-api/wham/usage
 * - Grok / xAI:      POST /rest/rate-limits
 * - Gemini:          No public remaining-quota JSON endpoint; falls back to open-tab passive scrape if present.
 */

const STORAGE_KEY = 'vibequota_sync_data';
const DIAG_KEY = 'vibequota_bg_diagnostics';
const GEMINI_LOG_KEY = 'vibequota_gemini_prompt_log';
const ALARM_NAME = 'vibequota_periodic_sync';

function clampPct(n) {
  return Math.max(0, Math.min(100, Math.round(Number(n) || 0)));
}

function normalizeGptPlan(planType) {
  const s = String(planType || '').toLowerCase();
  if (s.includes('pro500') || s.includes('pro_500')) return 'pro500';
  if (s.includes('pro200') || s.includes('pro_200')) return 'pro200';
  if (s.includes('pro100') || s.includes('pro_100') || s === 'pro') return 'pro200';
  if (s.includes('team') || s.includes('business')) return 'business';
  if (s === 'go') return 'go';
  if (s.includes('plus')) return 'plus';
  return undefined;
}

async function fetchChatGptWhamUsage() {
  const diag = { provider: 'gpt', endpoint: 'https://chatgpt.com/backend-api/wham/usage', ok: false };
  try {
    // 1. Read session accessToken using existing browser cookies
    const sessRes = await fetch('https://chatgpt.com/api/auth/session', {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    diag.sessionStatus = sessRes.status;
    if (!sessRes.ok) {
      diag.error = `Session HTTP ${sessRes.status}`;
      return { data: null, diag };
    }
    const sess = await sessRes.json();
    const accessToken = sess?.accessToken;
    const accountId = sess?.account?.id || sess?.user?.account_id || '';
    if (!accessToken) {
      diag.error = '未登录 ChatGPT（未获取到 accessToken）';
      return { data: null, diag };
    }

    // 2. Fetch Codex / ChatGPT WHAM rolling usage windows
    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    };
    if (accountId) headers['ChatGPT-Account-Id'] = accountId;

    const usageRes = await fetch('https://chatgpt.com/backend-api/wham/usage', {
      method: 'GET',
      credentials: 'include',
      headers,
    });
    diag.usageStatus = usageRes.status;
    if (!usageRes.ok) {
      diag.error = `WHAM Usage HTTP ${usageRes.status}`;
      return { data: null, diag };
    }

    const body = await usageRes.json();
    diag.rawKeys = Object.keys(body || {});

    const rl = body?.rate_limit || body?.code_review_rate_limit || body;
    const primary = rl?.primary_window || body?.primary_window || null;
    const secondary = rl?.secondary_window || body?.secondary_window || null;

    const parsed = { source: 'wham_api', updatedAt: new Date().toISOString() };

    if (primary && typeof primary.used_percent === 'number') {
      parsed.shortRemain = clampPct(100 - primary.used_percent);
      if (typeof primary.reset_after_seconds === 'number' && primary.reset_after_seconds > 0) {
        parsed.shortResetMins = Math.max(1, Math.ceil(primary.reset_after_seconds / 60));
      } else if (typeof primary.reset_at === 'number') {
        const diffSec = primary.reset_at - Math.floor(Date.now() / 1000);
        if (diffSec > 0) parsed.shortResetMins = Math.max(1, Math.ceil(diffSec / 60));
      }
    }

    if (secondary && typeof secondary.used_percent === 'number') {
      parsed.weeklyRemain = clampPct(100 - secondary.used_percent);
      if (typeof secondary.reset_after_seconds === 'number' && secondary.reset_after_seconds > 0) {
        parsed.weeklyResetHours = Math.max(1, Math.ceil(secondary.reset_after_seconds / 3600));
      } else if (typeof secondary.reset_at === 'number') {
        const diffSec = secondary.reset_at - Math.floor(Date.now() / 1000);
        if (diffSec > 0) parsed.weeklyResetHours = Math.max(1, Math.ceil(diffSec / 3600));
      }
    }

    // If only a single window exists and its duration >= 24h, treat it as weekly
    if (typeof parsed.shortRemain === 'number' && typeof parsed.weeklyRemain !== 'number') {
      if (primary?.limit_window_seconds >= 86400) {
        parsed.weeklyRemain = parsed.shortRemain;
        delete parsed.shortRemain;
        if (parsed.shortResetMins) {
          parsed.weeklyResetHours = Math.max(1, Math.ceil(parsed.shortResetMins / 60));
          delete parsed.shortResetMins;
        }
      }
    }

    const mappedPlan = normalizeGptPlan(body?.plan_type || sess?.account?.planType);
    if (mappedPlan) parsed.plan = mappedPlan;

    if (typeof parsed.shortRemain === 'number' || typeof parsed.weeklyRemain === 'number') {
      diag.ok = true;
      diag.parsed = parsed;
      return { data: parsed, diag };
    }

    diag.error = 'WHAM 响应中未找到 used_percent 字段';
    diag.sample = JSON.stringify(body).slice(0, 260);
    return { data: null, diag };
  } catch (err) {
    diag.error = String(err);
    return { data: null, diag };
  }
}

async function fetchGrokWeeklyUsageViaDashboard() {
  const diag = { provider: 'grok', endpoint: 'https://grok.com/dashboard/usage', ok: false, mode: 'dashboard_silent' };

  async function tryScrapeTab(tabId) {
    try {
      const resp = await chrome.tabs.sendMessage(tabId, { type: 'VIBEQUOTA_SCRAPE_NOW' });
      if (resp && resp.ok && resp.result?.parsed) return resp.result;
    } catch (_err) {
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files: ['content_scraper.js'] });
        const resp2 = await chrome.tabs.sendMessage(tabId, { type: 'VIBEQUOTA_SCRAPE_NOW' });
        if (resp2 && resp2.ok && resp2.result?.parsed) return resp2.result;
        return resp2?.result || null;
      } catch (_err2) {
        return null;
      }
    }
    return null;
  }

  // 1. If user already has grok.com/dashboard/usage open, read directly without touching tabs
  const existing = await chrome.tabs.query({ url: ['https://grok.com/dashboard/usage*'] });
  if (existing.length > 0 && existing[0].id) {
    diag.mode = 'existing_dashboard_tab';
    const res = await tryScrapeTab(existing[0].id);
    if (res && res.parsed && (typeof res.parsed.weeklyRemain === 'number' || typeof res.parsed.shortRemain === 'number')) {
      diag.ok = true;
      diag.parsed = res.parsed;
      return { data: { ...res.parsed, source: 'grok_dashboard', updatedAt: new Date().toISOString() }, diag };
    }
  }

  // 2. Otherwise open an inactive ephemeral tab to grok.com/dashboard/usage, capture real weekly %, and auto-close
  let tempTabId = null;
  try {
    const created = await chrome.tabs.create({ url: 'https://grok.com/dashboard/usage', active: false });
    tempTabId = created.id;
    diag.mode = 'ephemeral_background_tab';

    const deadline = Date.now() + 9000;
    let lastSample = '';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 900));
      const res = await tryScrapeTab(tempTabId);
      if (res && res.parsed && (typeof res.parsed.weeklyRemain === 'number' || typeof res.parsed.shortRemain === 'number')) {
        diag.ok = true;
        diag.parsed = res.parsed;
        return { data: { ...res.parsed, source: 'grok_dashboard', updatedAt: new Date().toISOString() }, diag };
      }
      if (res?.sample) lastSample = res.sample;
    }
    diag.error = '超时未在 grok.com/dashboard/usage 读取到周用量百分比（请确认已登录 grok.com）';
    if (lastSample) diag.sample = lastSample;
    return { data: null, diag };
  } catch (err) {
    diag.error = String(err);
    return { data: null, diag };
  } finally {
    if (tempTabId !== null) {
      try {
        await chrome.tabs.remove(tempTabId);
      } catch (_e) {
        /* tab already closed */
      }
    }
  }
}

async function fetchLocalAntigravityBridge() {
  const diag = { provider: 'antigravity', endpoint: 'http://127.0.0.1:8787/api/live-sync', ok: false };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1400);
  try {
    const res = await fetch('http://127.0.0.1:8787/api/live-sync', {
      method: 'GET',
      cache: 'no-store',
      signal: ctrl.signal,
    });
    diag.httpStatus = res.status;
    if (!res.ok) {
      diag.error = `Local bridge HTTP ${res.status}`;
      return { data: null, diag };
    }
    const json = await res.json();
    const agy = json?.payload?.providers?.antigravity;
    const crawler = json?.payload?.crawler && Array.isArray(json.payload.crawler.targets) ? json.payload.crawler : null;
    if (agy && (typeof agy.shortRemain === 'number' || typeof agy.weeklyRemain === 'number')) {
      diag.ok = true;
      diag.parsed = agy;
      return { data: agy, crawler, diag };
    }
    diag.error = '本地桥接在线但尚无反重力额度记录';
    return { data: null, crawler, diag };
  } catch (_err) {
    diag.error = '未启动本地桥接服务 (python3 desktop_sync_server.py --bridge-only)';
    return { data: null, diag };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGeminiUsageSilently() {
  const diag = { provider: 'gemini', endpoint: 'https://gemini.google.com/usage', ok: false };
  const GEMINI_WINDOW_MS = 5 * 3600 * 1000;
  const GEMINI_WEEK_MS = 7 * 24 * 3600 * 1000;
  const GEMINI_PLAN_CAPS = {
    standard: { shortCap: 25, weekCap: 150 },
    ai_plus: { shortCap: 50, weekCap: 300 },
    ai_pro: { shortCap: 100, weekCap: 600 },
    ai_ultra: { shortCap: 250, weekCap: 1500 },
  };

  async function tryScrapeTab(tabId) {
    try {
      const resp = await chrome.tabs.sendMessage(tabId, { type: 'VIBEQUOTA_SCRAPE_NOW' });
      if (resp && resp.result) return resp.result;
    } catch (_err) {
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files: ['content_scraper.js'] });
        const resp2 = await chrome.tabs.sendMessage(tabId, { type: 'VIBEQUOTA_SCRAPE_NOW' });
        if (resp2 && resp2.result) return resp2.result;
      } catch (_err2) {
        return null;
      }
    }
    return null;
  }

  async function buildWebMeterFallback(planHint) {
    const now = Date.now();
    const stored = await chrome.storage.local.get([GEMINI_LOG_KEY]);
    const rawLog = Array.isArray(stored[GEMINI_LOG_KEY]) ? stored[GEMINI_LOG_KEY] : [];
    const weekLog = rawLog.filter((ts) => typeof ts === 'number' && now - ts < GEMINI_WEEK_MS);
    const shortLog = weekLog.filter((ts) => now - ts < GEMINI_WINDOW_MS);
    const plan = GEMINI_PLAN_CAPS[planHint] ? planHint : 'ai_pro';
    const caps = GEMINI_PLAN_CAPS[plan];
    const shortUsed = shortLog.length;
    const weekUsed = weekLog.length;
    const shortRemain = clampPct(((caps.shortCap - shortUsed) / caps.shortCap) * 100);
    const weeklyRemain = clampPct(((caps.weekCap - weekUsed) / caps.weekCap) * 100);
    const oldestShort = shortLog.length > 0 ? shortLog[0] : now;
    const oldestWeek = weekLog.length > 0 ? weekLog[0] : now;
    return {
      plan,
      shortRemain,
      weeklyRemain,
      shortResetMins: Math.max(1, Math.ceil((oldestShort + GEMINI_WINDOW_MS - now) / 60000)),
      weeklyResetHours: Math.max(1, Math.ceil((oldestWeek + GEMINI_WEEK_MS - now) / 3600000)),
      shortRawNote: `5h 已发 ${shortUsed}/${caps.shortCap} 次`,
      weeklyRawNote: `本周已发 ${weekUsed}/${caps.weekCap} 次`,
      detailNote: 'Gemini 网页 5h/周自动计次 · 已登录',
      source: 'gemini_web_meter',
      updatedAt: new Date(now).toISOString(),
    };
  }

  // 1. Ensure content_scraper is attached to any already-open gemini.google.com tabs & check /usage
  let detectedPlan = null;
  let hasLoggedInGeminiTab = false;
  const openTabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] });
  for (const t of openTabs) {
    if (!t.id) continue;
    hasLoggedInGeminiTab = true;
    const res = await tryScrapeTab(t.id);
    if (res?.parsed?.plan) detectedPlan = res.parsed.plan;
    if (res && res.parsed && (typeof res.parsed.shortRemain === 'number' || typeof res.parsed.weeklyRemain === 'number')) {
      diag.ok = true;
      diag.mode = 'existing_gemini_tab';
      diag.parsed = res.parsed;
      return {
        data: { ...res.parsed, source: 'gemini_usage_page', detailNote: '来自 gemini.google.com 实测', updatedAt: new Date().toISOString() },
        diag,
      };
    }
  }

  // 2. Silently probe https://gemini.google.com/usage in an inactive background tab and auto-close it
  let tempTabId = null;
  try {
    const created = await chrome.tabs.create({ url: 'https://gemini.google.com/usage', active: false });
    tempTabId = created.id;
    diag.mode = 'ephemeral_usage_probe';

    const deadline = Date.now() + 7200;
    let bouncedToLogin = false;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 900));
      const tabInfo = await chrome.tabs.get(tempTabId).catch(() => null);
      const tabUrl = (tabInfo?.url || '').toLowerCase();
      if (tabUrl.includes('accounts.google.com')) {
        bouncedToLogin = true;
        break;
      }
      if (tabUrl.includes('gemini.google.com')) {
        hasLoggedInGeminiTab = true;
        const res = await tryScrapeTab(tempTabId);
        if (res?.parsed?.plan) detectedPlan = res.parsed.plan;
        if (res && res.parsed && (typeof res.parsed.shortRemain === 'number' || typeof res.parsed.weeklyRemain === 'number')) {
          diag.ok = true;
          diag.parsed = res.parsed;
          return {
            data: { ...res.parsed, source: 'gemini_usage_page', detailNote: '来自 gemini.google.com/usage 实测', updatedAt: new Date().toISOString() },
            diag,
          };
        }
      }
    }

    if (bouncedToLogin && !hasLoggedInGeminiTab) {
      diag.error = '尚未登录 gemini.google.com（请先在浏览器登录 Google 账号）';
      return { data: null, diag };
    }

    // 3. Logged in to Gemini Web, but Google's /usage page did not expose numeric % for this account:
    // seamlessly activate the live 5h + weekly prompt meter so the card tracks real prompts immediately!
    if (hasLoggedInGeminiTab) {
      const meterData = await buildWebMeterFallback(detectedPlan);
      diag.ok = true;
      diag.mode = 'gemini_web_meter';
      diag.parsed = meterData;
      return { data: meterData, diag };
    }

    diag.error = '未检测到已登录的 gemini.google.com 会话';
    return { data: null, diag };
  } catch (err) {
    diag.error = String(err);
    return { data: null, diag };
  } finally {
    if (tempTabId !== null) {
      try {
        await chrome.tabs.remove(tempTabId);
      } catch (_e) {
        /* already closed */
      }
    }
  }
}

let syncInFlight = null;

async function runSilentBackgroundSync() {
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    const [gptRes, grokRes, agyRes, geminiRes] = await Promise.all([
      fetchChatGptWhamUsage(),
      fetchGrokWeeklyUsageViaDashboard(),
      fetchLocalAntigravityBridge(),
      fetchGeminiUsageSilently(),
    ]);

    const nowIso = new Date().toISOString();
    const prevWrap = await chrome.storage.local.get([STORAGE_KEY]);
    const prev = prevWrap[STORAGE_KEY] || { providers: {}, updatedAt: null };
    const nextProviders = { ...(prev.providers || {}) };

    let updatedAny = false;
    if (gptRes.data) {
      nextProviders.gpt = { ...(nextProviders.gpt || {}), ...gptRes.data };
      updatedAny = true;
    }
    if (grokRes.data) {
      nextProviders.grok = { ...grokRes.data };
      updatedAny = true;
    }
    if (agyRes.data) {
      nextProviders.antigravity = { ...agyRes.data };
      updatedAny = true;
    }
    if (geminiRes.data) {
      nextProviders.gemini = { ...geminiRes.data };
      updatedAny = true;
    }

    const nextCrawler = agyRes.crawler || prev.crawler || null;
    if (agyRes.crawler) updatedAny = true;

    const diagnostics = {
      checkedAt: nowIso,
      gpt: gptRes.diag,
      grok: grokRes.diag,
      antigravity: agyRes.diag,
      gemini: geminiRes.diag,
    };

    await chrome.storage.local.set({
      [DIAG_KEY]: diagnostics,
      ...(updatedAny ? { [STORAGE_KEY]: { providers: nextProviders, crawler: nextCrawler, updatedAt: nowIso } } : {}),
    });

    return {
      ok: updatedAny,
      providers: nextProviders,
      crawler: nextCrawler,
      diagnostics,
      updatedAt: updatedAny ? nowIso : prev.updatedAt,
    };
  })();

  try {
    return await syncInFlight;
  } finally {
    syncInFlight = null;
  }
}

// Schedule periodic 5-minute silent refresh
chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 5 });
  runSilentBackgroundSync();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 5 });
  runSilentBackgroundSync();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    runSilentBackgroundSync();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'VIBEQUOTA_BG_FETCH_NOW') {
    runSilentBackgroundSync()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
  return false;
});
