/**
 * VibeQuota MV3 Background Service Worker (background.js)
 * Zero-tab silent background quota sync using existing logged-in browser session cookies:
 * - ChatGPT / Codex: GET /api/auth/session -> GET /backend-api/wham/usage
 * - Grok / xAI:      POST /rest/rate-limits
 * - Gemini:          No public remaining-quota JSON endpoint; falls back to open-tab passive scrape if present.
 */

const STORAGE_KEY = 'vibequota_sync_data';
const DIAG_KEY = 'vibequota_bg_diagnostics';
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

async function fetchGrokRateLimits() {
  const diag = { provider: 'grok', endpoint: 'https://grok.com/rest/rate-limits', ok: false };
  const payloads = [
    { requestKind: 'DEFAULT', modelName: 'grok-3' },
    { requestKind: 'DEFAULT', modelName: 'grok-4' },
    { requestKind: 'REASONING', modelName: 'grok-3' },
  ];

  for (const bodyObj of payloads) {
    try {
      const res = await fetch('https://grok.com/rest/rate-limits', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(bodyObj),
      });
      diag.httpStatus = res.status;
      if (!res.ok) {
        diag.error = `Grok HTTP ${res.status}`;
        if (res.status === 401 || res.status === 403) break;
        continue;
      }

      const json = await res.json();
      diag.rawKeys = Object.keys(json || {});

      const rem = typeof json?.remainingQueries === 'number'
        ? json.remainingQueries
        : typeof json?.remainingTokens === 'number'
        ? json.remainingTokens
        : null;
      const tot = typeof json?.totalQueries === 'number'
        ? json.totalQueries
        : typeof json?.totalTokens === 'number'
        ? json.totalTokens
        : typeof json?.highEffortRateLimits?.cost === 'number'
        ? null
        : null;

      if (rem !== null) {
        // Estimate default total if Grok omits totalQueries (SuperGrok/X typical 2h windows)
        const denom = tot && tot > 0 ? tot : Math.max(rem, 20);
        const parsed = {
          source: 'grok_api',
          shortRemain: clampPct((rem / denom) * 100),
          remainingQueries: rem,
          totalQueries: tot || denom,
          updatedAt: new Date().toISOString(),
        };
        const waitSec = typeof json?.waitTimeSeconds === 'number' && json.waitTimeSeconds > 0
          ? json.waitTimeSeconds
          : typeof json?.windowSizeSeconds === 'number' && json.windowSizeSeconds > 0
          ? json.windowSizeSeconds
          : null;
        if (waitSec) {
          parsed.shortResetMins = Math.max(1, Math.ceil(waitSec / 60));
        }
        diag.ok = true;
        diag.parsed = parsed;
        diag.rawSample = JSON.stringify(json).slice(0, 220);
        return { data: parsed, diag };
      }

      diag.sample = JSON.stringify(json).slice(0, 220);
    } catch (err) {
      diag.error = String(err);
    }
  }

  return { data: null, diag };
}

async function runSilentBackgroundSync() {
  const [gptRes, grokRes] = await Promise.all([
    fetchChatGptWhamUsage(),
    fetchGrokRateLimits(),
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
    nextProviders.grok = { ...(nextProviders.grok || {}), ...grokRes.data };
    updatedAny = true;
  }

  const diagnostics = {
    checkedAt: nowIso,
    gpt: gptRes.diag,
    grok: grokRes.diag,
    gemini: {
      provider: 'gemini',
      ok: Boolean(nextProviders.gemini && (typeof nextProviders.gemini.shortRemain === 'number' || typeof nextProviders.gemini.weeklyRemain === 'number')),
      note: 'Google 未开放剩余额度 JSON 接口，仅在访问 AI Studio/Gemini 限额页时被动同步或手动校准',
    },
  };

  await chrome.storage.local.set({
    [DIAG_KEY]: diagnostics,
    ...(updatedAny ? { [STORAGE_KEY]: { providers: nextProviders, updatedAt: nowIso } } : {}),
  });

  return {
    ok: updatedAny,
    providers: nextProviders,
    diagnostics,
    updatedAt: updatedAny ? nowIso : prev.updatedAt,
  };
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
