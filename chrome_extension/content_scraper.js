(() => {
  const STORAGE_KEY = 'vibequota_sync_data';

  function detectProvider() {
    const host = window.location.hostname.toLowerCase();
    if (host.includes('chatgpt.com')) return 'gpt';
    if (host.includes('claude.ai')) return 'claude';
    if (host.includes('gemini.google.com')) return 'gemini';
    return null;
  }

  function clampPct(n) {
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  function parseCountdownMinutes(text) {
    if (!text) return null;
    const s = text.toLowerCase();

    const dh = s.match(/(\d+)\s*(?:d|day|days|天)\s*(?:(\d+)\s*(?:h|hr|hrs|hour|hours|小时|时))?/);
    if (dh) {
      const days = parseInt(dh[1], 10);
      const hours = parseInt(dh[2] || '0', 10);
      if (days > 0 || hours > 0) return days * 24 * 60 + hours * 60;
    }

    const hm = s.match(/(\d+)\s*(?:h|hr|hrs|hour|hours|小时|时)\s*(?:(\d+)\s*(?:m|min|mins|minute|minutes|分钟|分))?/);
    if (hm) {
      const hours = parseInt(hm[1], 10);
      const mins = parseInt(hm[2] || '0', 10);
      if (hours > 0 || mins > 0) return hours * 60 + mins;
    }

    const mOnly = s.match(/(\d+)\s*(?:m|min|mins|minute|minutes|分钟|分)\b/);
    if (mOnly) {
      const mins = parseInt(mOnly[1], 10);
      if (mins > 0) return mins;
    }

    return null;
  }

  function parseQuotaText(rawText) {
    const lines = rawText
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean);

    const shortCandidates = [];
    const weeklyCandidates = [];
    const genericCandidates = [];
    let shortResetMins = null;
    let weeklyResetHours = null;

    const shortKw = /(?:(?<!\d)(?<!d\s)(?<!天\s)5\s*(?:h|hr|hrs|hour|hours|小时)\b|five[- ]hour|session|current|当前|窗口)/i;
    const weeklyKw = /(week|weekly|每周|周额度|7\s*day|month|monthly|每月)/i;
    const usedKw = /(used|spent|consumed|已用|已消耗|使用率|usage)/i;
    const remainKw = /(remain|remaining|left|available|剩余|可用|余量)/i;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const labelCtx = lines.slice(Math.max(0, i - 1), i + 1).join(' ');
      const ctx = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 2)).join(' ');

      const pctMatches = [...line.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)];
      for (const m of pctMatches) {
        const val = parseFloat(m[1]);
        if (Number.isNaN(val) || val < 0 || val > 100) continue;

        let isRemain = remainKw.test(line);
        let isUsed = usedKw.test(line);
        if (!isRemain && !isUsed) {
          isRemain = remainKw.test(labelCtx);
          isUsed = usedKw.test(labelCtx);
        }

        const remain = isUsed && !isRemain ? clampPct(100 - val) : clampPct(val);

        if (weeklyKw.test(labelCtx) && !shortKw.test(line)) {
          weeklyCandidates.push(remain);
        } else if (shortKw.test(labelCtx)) {
          shortCandidates.push(remain);
        } else {
          genericCandidates.push(remain);
        }
      }

      if (/(reset|refresh|renew|重置|刷新|恢复|in\s+\d)/i.test(labelCtx)) {
        const mins = parseCountdownMinutes(line);
        if (mins !== null) {
          const isWeeklyCd = mins >= 12 * 60 || (weeklyKw.test(labelCtx) && !shortKw.test(labelCtx));
          if (isWeeklyCd) {
            if (weeklyResetHours === null) {
              weeklyResetHours = Math.max(1, Math.round(mins / 60));
            }
          } else if (shortResetMins === null) {
            shortResetMins = mins;
          }
        }
      }
    }

    const parsed = {};
    if (shortCandidates.length > 0) {
      parsed.shortRemain = shortCandidates[0];
    } else if (genericCandidates.length > 0) {
      parsed.shortRemain = genericCandidates[0];
    }

    if (weeklyCandidates.length > 0) {
      parsed.weeklyRemain = weeklyCandidates[0];
    } else if (genericCandidates.length >= 2) {
      parsed.weeklyRemain = genericCandidates[1];
    }

    if (shortResetMins !== null) parsed.shortResetMins = shortResetMins;
    if (weeklyResetHours !== null) parsed.weeklyResetHours = weeklyResetHours;

    return parsed;
  }

  function isLikelyUsageView(provider) {
    const url = (window.location.href || '').toLowerCase();
    if (provider === 'gpt') return url.includes('usage') || url.includes('settings');
    if (provider === 'claude') return url.includes('usage') || url.includes('settings');
    if (provider === 'gemini') return true;
    return false;
  }

  function scrapeAndPersist(force = false) {
    const provider = detectProvider();
    if (!provider) return null;
    if (!force && !isLikelyUsageView(provider)) return null;

    const text = document.body ? document.body.innerText || '' : '';
    const parsed = parseQuotaText(text);
    if (Object.keys(parsed).length === 0) return null;

    const nowIso = new Date().toISOString();
    chrome.storage.local.get([STORAGE_KEY], (res) => {
      const prev = res[STORAGE_KEY] || { providers: {}, updatedAt: nowIso };
      const next = {
        providers: {
          ...(prev.providers || {}),
          [provider]: {
            ...(prev.providers?.[provider] || {}),
            ...parsed,
            updatedAt: nowIso,
          },
        },
        updatedAt: nowIso,
      };
      chrome.storage.local.set({ [STORAGE_KEY]: next });
    });

    return { provider, parsed, updatedAt: nowIso };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'VIBEQUOTA_SCRAPE_NOW') {
      const result = scrapeAndPersist(true);
      sendResponse({ ok: Boolean(result), result });
    }
    return true;
  });

  // Initial delayed scan after SPA hydration + periodic lightweight refresh
  setTimeout(() => scrapeAndPersist(false), 3000);
  setInterval(() => scrapeAndPersist(false), 45000);
})();
