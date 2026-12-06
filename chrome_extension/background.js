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
  const diag = { provider: 'grok', endpoint: 'https://grok.com/rest/rate-limits', ok: false, attempts: [] };
  const payloads = [
    { requestKind: 'DEFAULT', modelName: 'grok-4.7' },
    { requestKind: 'DEFAULT', modelName: 'grok-4.6' },
    { requestKind: 'DEFAULT', modelName: 'grok-4' },
    { requestKind: 'DEFAULT', modelName: 'grok-3' },
  ];

  // Track observed maximums in local storage so we don't fabricate a fake denominator of 20
  const peakKey = 'vibequota_grok_peaks';
  const peakWrap = await chrome.storage.local.get([peakKey]);
  const peaks = { ...(peakWrap[peakKey] || {}) };

  function extractBucket(obj, bucketName) {
    if (!obj || typeof obj !== 'object') return null;
    const rem = typeof obj.remainingQueries === 'number'
      ? obj.remainingQueries
      : typeof obj.remainingTokens === 'number'
      ? obj.remainingTokens
      : typeof obj.remaining === 'number'
      ? obj.remaining
      : null;
    if (rem === null) return null;

    const explicitTotal = typeof obj.totalQueries === 'number' && obj.totalQueries > 0
      ? obj.totalQueries
      : typeof obj.totalTokens === 'number' && obj.totalTokens > 0
      ? obj.totalTokens
      : typeof obj.maxQueries === 'number' && obj.maxQueries > 0
      ? obj.maxQueries
      : typeof obj.limit === 'number' && obj.limit > 0
      ? obj.limit
      : null;

    const unit = typeof obj.remainingQueries === 'number' ? '次' : 'tokens';
    let denom = explicitTotal;
    if (!denom) {
      const prevPeak = Number(peaks[bucketName]) || 0;
      const nextPeak = Math.max(prevPeak, rem);
      if (nextPeak > 0) {
        peaks[bucketName] = nextPeak;
        denom = nextPeak;
      }
    }

    const pct = denom && denom > 0 ? clampPct((rem / denom) * 100) : null;
    const waitSec = typeof obj.waitTimeSeconds === 'number' && obj.waitTimeSeconds > 0
      ? obj.waitTimeSeconds
      : typeof obj.windowSizeSeconds === 'number' && obj.windowSizeSeconds > 0
      ? obj.windowSizeSeconds
      : null;

    return { rem, total: explicitTotal, denom, pct, unit, waitSec };
  }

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
      const attempt = { model: bodyObj.modelName, kind: bodyObj.requestKind, status: res.status };
      if (!res.ok) {
        attempt.error = `HTTP ${res.status}`;
        diag.attempts.push(attempt);
        diag.error = `Grok HTTP ${res.status}`;
        if (res.status === 401 || res.status === 403) break;
        continue;
      }

      const json = await res.json();
      attempt.keys = Object.keys(json || {});
      attempt.sample = JSON.stringify(json).slice(0, 260);
      diag.attempts.push(attempt);

      // Parse primary (lowEffort / top-level) and secondary (highEffort / reasoning) buckets
      const lowBucket = extractBucket(json?.lowEffortRateLimits, `low_${bodyObj.modelName}`) || extractBucket(json, `top_${bodyObj.modelName}`);
      const highBucket = extractBucket(json?.highEffortRateLimits, `high_${bodyObj.modelName}`);

      if (lowBucket || highBucket) {
        await chrome.storage.local.set({ [peakKey]: peaks });
        const parsed = {
          source: 'grok_api',
          modelName: bodyObj.modelName,
          updatedAt: new Date().toISOString(),
        };
        if (lowBucket) {
          if (lowBucket.pct !== null) parsed.shortRemain = lowBucket.pct;
          parsed.shortRawNote = lowBucket.total
            ? `剩余 ${lowBucket.rem}/${lowBucket.total} ${lowBucket.unit}`
            : `剩余 ${lowBucket.rem} ${lowBucket.unit}`;
          if (lowBucket.waitSec) parsed.shortResetMins = Math.max(1, Math.ceil(lowBucket.waitSec / 60));
        }
        if (highBucket) {
          if (highBucket.pct !== null) parsed.weeklyRemain = highBucket.pct;
          parsed.weeklyRawNote = highBucket.total
            ? `推理剩余 ${highBucket.rem}/${highBucket.total} ${highBucket.unit}`
            : `推理剩余 ${highBucket.rem} ${highBucket.unit}`;
          if (highBucket.waitSec) parsed.weeklyResetHours = Math.max(1, Math.ceil(highBucket.waitSec / 3600));
        }

        diag.ok = true;
        diag.parsed = parsed;
        return { data: parsed, diag };
      }
    } catch (err) {
      diag.error = String(err);
      diag.attempts.push({ model: bodyObj.modelName, error: String(err) });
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
