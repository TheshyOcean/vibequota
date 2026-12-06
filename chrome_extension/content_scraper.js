(() => {
  const STORAGE_KEY = 'vibequota_sync_data';

  function detectProvider() {
    const host = window.location.hostname.toLowerCase();
    if (host.includes('chatgpt.com')) return 'gpt';
    if (host.includes('claude.ai')) return 'claude';
    if (host.includes('gemini.google.com') || host.includes('aistudio.google.com')) return 'gemini';
    return null;
  }

  function clampPct(n) {
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  function parseClockTimeMinutes(text) {
    // Handles strings like "Resets at 4:00 PM", "Resets 16:30", "将于 14:30 重置"
    if (!text) return null;
    const m = text.match(/(?:at|于|reset[s]?\s+(?:at\s+)?|刷新[：:\s]*)(\d{1,2}):(\d{2})\s*(am|pm)?/i);
    if (!m) return null;
    let h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    const ampm = (m[3] || '').toLowerCase();
    if (ampm === 'pm' && h < 12) h += 12;
    if (ampm === 'am' && h === 12) h = 0;
    if (h > 23 || min > 59) return null;
    const now = new Date();
    const target = new Date(now);
    target.setHours(h, min, 0, 0);
    if (target.getTime() <= now.getTime()) {
      target.setDate(target.getDate() + 1);
    }
    const diffMins = Math.round((target.getTime() - now.getTime()) / 60000);
    return diffMins > 0 && diffMins <= 24 * 60 ? diffMins : null;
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

    return parseClockTimeMinutes(text);
  }

  function parseAriaProgressBars() {
    // Fallback for pages where usage is shown in role="progressbar" elements
    const bars = Array.from(document.querySelectorAll('[role="progressbar"][aria-valuenow]'));
    const found = [];
    for (const el of bars) {
      const raw = parseFloat(el.getAttribute('aria-valuenow') || '');
      const max = parseFloat(el.getAttribute('aria-valuemax') || '100') || 100;
      if (Number.isNaN(raw) || raw < 0) continue;
      const pct = clampPct((raw / max) * 100);
      const containerText = (el.closest('section, article, li, div')?.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ');
      found.push({ pct, text: containerText });
    }
    return found;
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

    const shortKw = /(?:(?<!\d)(?<!d\s)(?<!天\s)5\s*(?:h|hr|hrs|hour|hours|小时)\b|five[- ]hour|current\s*session|session\s*limit|当前会话|5小时|短窗口)/i;
    const weeklyKw = /(week|weekly|all\s*models|每周|周额度|周上限|7\s*day|month|monthly|每月)/i;
    const usedKw = /(used|spent|consumed|已用|已使用|已消耗|使用率)/i;
    const remainKw = /(remain|remaining|left|available|剩余|可用|余量)/i;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Look back up to 3 lines for section headings (handles Heading -> Reset time -> XX% used)
      const back3 = lines.slice(Math.max(0, i - 3), i + 1).join(' ');
      const back1 = lines.slice(Math.max(0, i - 1), i + 1).join(' ');

      const pctMatches = [...line.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)];
      for (const m of pctMatches) {
        const val = parseFloat(m[1]);
        if (Number.isNaN(val) || val < 0 || val > 100) continue;

        let isRemain = remainKw.test(line);
        let isUsed = usedKw.test(line);
        if (!isRemain && !isUsed) {
          isRemain = remainKw.test(back1);
          isUsed = usedKw.test(back1);
        }

        const remain = isUsed && !isRemain ? clampPct(100 - val) : clampPct(val);

        // Prefer nearest heading signal (back1 first, then back3)
        if (weeklyKw.test(back1) && !shortKw.test(line)) {
          weeklyCandidates.push(remain);
        } else if (shortKw.test(back1)) {
          shortCandidates.push(remain);
        } else if (weeklyKw.test(back3) && !shortKw.test(back1)) {
          weeklyCandidates.push(remain);
        } else if (shortKw.test(back3)) {
          shortCandidates.push(remain);
        } else {
          genericCandidates.push(remain);
        }
      }

      if (/(reset|refresh|renew|重置|刷新|恢复|in\s+\d)/i.test(back1)) {
        const mins = parseCountdownMinutes(line);
        if (mins !== null) {
          const isWeeklyCd = mins >= 12 * 60 || (weeklyKw.test(back3) && !shortKw.test(back1));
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

    // Secondary fallback: ARIA progressbars if text didn't yield both metrics
    if (shortCandidates.length === 0 && weeklyCandidates.length === 0 && genericCandidates.length === 0) {
      const bars = parseAriaProgressBars();
      for (const b of bars) {
        const isUsed = usedKw.test(b.text) && !remainKw.test(b.text);
        const remain = isUsed ? clampPct(100 - b.pct) : b.pct;
        if (weeklyKw.test(b.text)) weeklyCandidates.push(remain);
        else if (shortKw.test(b.text)) shortCandidates.push(remain);
        else genericCandidates.push(remain);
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
    const txt = (document.body?.innerText || '').slice(0, 4000).toLowerCase();
    if (provider === 'gpt') {
      return url.includes('usage') || url.includes('codex') || url.includes('settings') || txt.includes('5-hour') || txt.includes('usage limit');
    }
    if (provider === 'claude') {
      return url.includes('usage') || url.includes('settings') || txt.includes('current session') || txt.includes('weekly limits');
    }
    if (provider === 'gemini') {
      return url.includes('usage') || url.includes('rate-limit') || txt.includes('usage limit') || txt.includes('使用限额') || txt.includes('用量');
    }
    return false;
  }

  function scrapeAndPersist(force = false) {
    const provider = detectProvider();
    if (!provider) return null;
    if (!force && !isLikelyUsageView(provider)) return null;

    const text = document.body ? document.body.innerText || '' : '';
    const parsed = parseQuotaText(text);
    if (Object.keys(parsed).length === 0) {
      return {
        provider,
        parsed: {},
        url: window.location.href,
        sample: text.replace(/\s+/g, ' ').trim().slice(0, 220),
      };
    }

    const nowIso = new Date().toISOString();
    chrome.storage.local.get([STORAGE_KEY], (res) => {
      const prev = res[STORAGE_KEY] || { providers: {}, updatedAt: nowIso };
      const next = {
        providers: {
          ...(prev.providers || {}),
          [provider]: {
            ...(prev.providers?.[provider] || {}),
            ...parsed,
            url: window.location.href,
            updatedAt: nowIso,
          },
        },
        updatedAt: nowIso,
      };
      chrome.storage.local.set({ [STORAGE_KEY]: next });
    });

    return { provider, parsed, url: window.location.href, updatedAt: nowIso };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'VIBEQUOTA_SCRAPE_NOW') {
      const result = scrapeAndPersist(true);
      const ok = Boolean(result && result.parsed && Object.keys(result.parsed).length > 0);
      sendResponse({ ok, result });
    }
    return true;
  });

  // Debounced MutationObserver to catch async React/SPA hydration of Settings > Usage panels
  let obsTimer = null;
  const observer = new MutationObserver(() => {
    if (obsTimer) return;
    obsTimer = setTimeout(() => {
      obsTimer = null;
      scrapeAndPersist(false);
    }, 900);
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // Initial delayed scans + periodic refresh
  setTimeout(() => scrapeAndPersist(false), 1800);
  setTimeout(() => scrapeAndPersist(false), 5000);
  setInterval(() => scrapeAndPersist(false), 30000);
})();
