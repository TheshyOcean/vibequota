(() => {
  const STORAGE_KEY = 'vibequota_sync_data';

  function detectProvider() {
    const host = window.location.hostname.toLowerCase();
    if (host.includes('chatgpt.com')) return 'gpt';
    if (host.includes('grok.com') || host.includes('cursor.com') || (host.includes('x.com') && window.location.pathname.toLowerCase().includes('grok'))) return 'grok';
    if (host.includes('gemini.google.com') || host.includes('aistudio.google.com')) return 'gemini';
    return null;
  }

  function clampPct(n) {
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  function parseClockTimeMinutes(text) {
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
    if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
    const diffMins = Math.round((target.getTime() - now.getTime()) / 60000);
    return diffMins > 0 && diffMins <= 24 * 60 ? diffMins : null;
  }

  function parseDateResetMinutes(text) {
    // Handles Chinese dates like "12月10日 重置" or English "Dec 10"
    // Computes calendar-day delta so Dec 6 23:42 -> Dec 10 equals 4 days (96h), not 72h.
    if (!text) return null;
    const now = new Date();
    let month = null;
    let day = null;

    const cnDate = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
    if (cnDate) {
      month = parseInt(cnDate[1], 10) - 1;
      day = parseInt(cnDate[2], 10);
    } else {
      const enDate = text.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})\b/i);
      if (enDate) {
        const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
        month = months[enDate[1].toLowerCase().slice(0, 3)];
        day = parseInt(enDate[2], 10);
      }
    }

    if (month === null || day === null || month < 0 || month > 11 || day < 1 || day > 31) return null;
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const targetStart = new Date(now.getFullYear(), month, day);
    if (targetStart.getTime() <= todayStart.getTime()) {
      targetStart.setFullYear(targetStart.getFullYear() + 1);
    }
    const diffDays = Math.round((targetStart.getTime() - todayStart.getTime()) / 86400000);
    return diffDays > 0 && diffDays <= 45 ? diffDays * 24 * 60 : null;
  }

  function parseExplicitDurationMinutes(text) {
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

    const mOnly = s.match(/(\d+)\s*(?:m|min|mins|minute|minutes|分钟|分)(?![a-z])/);
    if (mOnly) {
      const mins = parseInt(mOnly[1], 10);
      if (mins > 0) return mins;
    }

    return parseClockTimeMinutes(text);
  }

  function parseCountdownMinutes(text) {
    return parseExplicitDurationMinutes(text) || parseDateResetMinutes(text);
  }

  function detectPlanFromText(provider, rawText) {
    if (!rawText) return null;
    if (provider === 'gpt') {
      if (/Pro\s*500/i.test(rawText)) return 'pro500';
      if (/Pro\s*200/i.test(rawText)) return 'pro200';
      if (/Pro\s*100/i.test(rawText)) return 'pro100';
      if (/Business\s*Standard/i.test(rawText)) return 'business';
      if (/(?:你的\s*Plus|Plus\s*(?:套餐|plan))/i.test(rawText)) return 'plus';
    } else if (provider === 'grok') {
      if (/(?:Ultra\s*(?:有效|已包含|Active)|SuperGrok\s*Heavy)/i.test(rawText)) return 'supergrok_heavy';
      if (/(?:Super\s*(?:有效|已包含|Active)|SuperGrok\s*(?:有效|已包含|Active))/i.test(rawText)) return 'supergrok';
      if (/(?:Premium\+?\s*(?:有效|已包含|Active)|X\s*Premium\s*(?:有效|Active))/i.test(rawText)) return 'x_premium';
    } else if (provider === 'gemini') {
      if (/AI\s*Ultra/i.test(rawText)) return 'ai_ultra';
      if (/AI\s*Pro/i.test(rawText)) return 'ai_pro';
      if (/AI\s*Plus/i.test(rawText)) return 'ai_plus';
    }
    return null;
  }

  function parseAriaProgressBars() {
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

  function parseQuotaText(rawText, provider) {
    const lines = rawText
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean);

    const shortCandidates = [];
    const weeklyCandidates = [];
    const genericCandidates = [];
    let shortResetMins = null;
    let weeklyResetHours = null;

    // Do NOT put \b after CJK characters (\b only works on ASCII \w).
    const shortKw = /(?:(?<!\d)(?<!d\s)(?<!天\s)[25]\s*(?:(?:h|hr|hrs|hour|hours)\b|小时)|five[- ]hour|two[- ]hour|current\s*session|session\s*limit|当前会话|短窗口|5\s*小时用量上限)/i;
    const weeklyKw = /(?:week|weekly|all\s*models|每周用量限额|每周用量|每周限额|每周|周限额|周额度|周上限|7\s*day|month|monthly|每月)/i;
    const usedKw = /(?:used|spent|consumed|已用|已使用|已消耗|使用率)/i;
    const remainKw = /(?:remain|remaining|left|available|剩余|可用|余量)/i;

    let dateFallbackWeeklyHours = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const nextLine = lines[i + 1] || '';
      const back1 = lines.slice(Math.max(0, i - 1), i + 1).join(' ');
      const back3 = lines.slice(Math.max(0, i - 3), i + 1).join(' ');
      const around1 = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 2)).join(' ');

      // 1) Percentage patterns (handles both "54% 已用" on same line AND "54%\n已用" split across adjacent DOM nodes!)
      const pctMatches = [...line.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)];
      for (const m of pctMatches) {
        const val = parseFloat(m[1]);
        if (Number.isNaN(val) || val < 0 || val > 100) continue;

        let isRemain = remainKw.test(line);
        let isUsed = usedKw.test(line);
        if (!isRemain && !isUsed && nextLine && !/\d\s*%/.test(nextLine)) {
          isRemain = remainKw.test(nextLine);
          isUsed = usedKw.test(nextLine);
        }
        if (!isRemain && !isUsed) {
          isRemain = remainKw.test(back1);
          isUsed = usedKw.test(back1);
        }

        const remain = isUsed && !isRemain ? clampPct(100 - val) : clampPct(val);

        if (shortKw.test(line)) shortCandidates.push(remain);
        else if (weeklyKw.test(line)) weeklyCandidates.push(remain);
        else if (shortKw.test(back1)) shortCandidates.push(remain);
        else if (weeklyKw.test(back1)) weeklyCandidates.push(remain);
        else if (weeklyKw.test(back3) && !shortKw.test(back1)) weeklyCandidates.push(remain);
        else if (shortKw.test(back3)) shortCandidates.push(remain);
        else genericCandidates.push(remain);
      }

      // 2) Fraction / ratio patterns
      const fracMatch = line.match(/(\d{1,4})\s*\/\s*(\d{1,4})/);
      if (fracMatch && /(?:query|queries|message|messages|prompt|prompts|request|requests|limit|left|remain|used|次|条|剩余|已用|额度|上限)/i.test(back1)) {
        const num = parseInt(fracMatch[1], 10);
        const den = parseInt(fracMatch[2], 10);
        if (den > 0 && num <= den) {
          const isUsed = usedKw.test(back1) && !remainKw.test(back1);
          const ratioPct = clampPct((num / den) * 100);
          const remain = isUsed ? clampPct(100 - ratioPct) : ratioPct;
          if (weeklyKw.test(back1)) weeklyCandidates.push(remain);
          else if (shortKw.test(back1)) shortCandidates.push(remain);
          else genericCandidates.push(remain);
        }
      }

      // Prefer explicit duration ("4 天后") over calendar date ("12月10日")
      if (/(?:reset|refresh|renew|重置|刷新|恢复|in\s+\d|天后|小时后)/i.test(around1)) {
        const explicitMins = parseExplicitDurationMinutes(line) || parseExplicitDurationMinutes(around1);
        if (explicitMins !== null) {
          const isWeeklyCd = explicitMins >= 12 * 60 || (weeklyKw.test(back3) && !shortKw.test(back1));
          if (isWeeklyCd) {
            if (weeklyResetHours === null) weeklyResetHours = Math.max(1, Math.round(explicitMins / 60));
          } else if (shortResetMins === null) {
            shortResetMins = explicitMins;
          }
        } else if (dateFallbackWeeklyHours === null) {
          const dateMins = parseDateResetMinutes(line) || parseDateResetMinutes(around1);
          if (dateMins !== null) dateFallbackWeeklyHours = Math.max(1, Math.round(dateMins / 60));
        }
      }
    }
    if (weeklyResetHours === null && dateFallbackWeeklyHours !== null) {
      weeklyResetHours = dateFallbackWeeklyHours;
    }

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
    if (shortCandidates.length > 0) parsed.shortRemain = shortCandidates[0];
    else if (genericCandidates.length > 0) parsed.shortRemain = genericCandidates[0];

    if (weeklyCandidates.length > 0) parsed.weeklyRemain = weeklyCandidates[0];
    else if (genericCandidates.length >= 2) parsed.weeklyRemain = genericCandidates[1];

    if (shortResetMins !== null) parsed.shortResetMins = shortResetMins;
    if (weeklyResetHours !== null) parsed.weeklyResetHours = weeklyResetHours;

    const detectedPlan = detectPlanFromText(provider, rawText);
    if (detectedPlan) parsed.plan = detectedPlan;

    return parsed;
  }

  function isLikelyUsageView(provider, bodyText) {
    const url = (window.location.href || '').toLowerCase();
    const txt = (bodyText || '').toLowerCase();
    if (provider === 'gpt') {
      return (
        url.includes('usage') ||
        url.includes('codex') ||
        url.includes('settings') ||
        /5\s*(?:hour|小时)|用量上限|每周限额|管理用量|usage\s*limit/i.test(txt)
      );
    }
    if (provider === 'grok') {
      return (
        url.includes('/dashboard/usage') ||
        url.includes('usage') ||
        url.includes('settings') ||
        /每周用量限额|会员与用量|weekly\s*usage\s*limit|included\s*in\s*(?:premium|super|ultra)/i.test(txt)
      );
    }
    if (provider === 'gemini') {
      return (
        url.includes('usage') ||
        url.includes('rate-limit') ||
        /usage\s*limit|使用限额|用量限制|rate\s*limit/i.test(txt)
      );
    }
    return false;
  }

  function collectVisibleText(root) {
    if (!root) return '';
    let out = root.innerText || '';
    // Also traverse open Shadow DOM trees if a provider renders usage inside custom elements
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    let shadowCount = 0;
    while (node && shadowCount < 40) {
      if (node.shadowRoot) {
        shadowCount += 1;
        out += '\n' + (node.shadowRoot.textContent || '');
      }
      node = walker.nextNode();
    }
    return out;
  }

  function scrapeAndPersist(force = false) {
    const provider = detectProvider();
    if (!provider) return null;

    const text = document.body ? collectVisibleText(document.body) : '';
    if (!force && !isLikelyUsageView(provider, text)) return null;

    const parsed = parseQuotaText(text, provider);
    const hasMetrics = typeof parsed.shortRemain === 'number' || typeof parsed.weeklyRemain === 'number';
    if (!hasMetrics) {
      // Extract lines around '%' or quota keywords for easy troubleshooting
      const interesting = text
        .split(/\r?\n/)
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .filter((l) => l && /(%|limit|usage|reset|quota|剩余|已用|限额|额度|上限|重置)/i.test(l))
        .slice(0, 12)
        .join(' | ');
      return {
        provider,
        parsed: {},
        url: window.location.href,
        sample: (interesting || text.replace(/\s+/g, ' ').trim()).slice(0, 320),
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
      const ok = Boolean(
        result &&
        result.parsed &&
        (typeof result.parsed.shortRemain === 'number' || typeof result.parsed.weeklyRemain === 'number')
      );
      sendResponse({ ok, result });
    }
    return true;
  });

  let obsTimer = null;
  const observer = new MutationObserver(() => {
    if (obsTimer) return;
    obsTimer = setTimeout(() => {
      obsTimer = null;
      scrapeAndPersist(false);
    }, 200);
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // Capture transient usage popovers immediately after user clicks inside the page
  document.addEventListener('click', () => {
    setTimeout(() => scrapeAndPersist(false), 320);
  }, true);

  // ===================== SELF-BUILT GEMINI WEB 5H ROLLING PROMPT METER =====================
  // Since Google exposes no JSON percentage API on gemini.google.com, automatically count
  // real user prompts sent on gemini.google.com within a 5-hour sliding window + detect rate-limit banners.
  const GEMINI_LOG_KEY = 'vibequota_gemini_prompt_log';
  const GEMINI_WINDOW_MS = 5 * 3600 * 1000;
  const GEMINI_WEEK_MS = 7 * 24 * 3600 * 1000;
  const GEMINI_PLAN_CAPS = {
    standard: { shortCap: 25, weekCap: 150 },
    ai_plus: { shortCap: 50, weekCap: 300 },
    ai_pro: { shortCap: 100, weekCap: 600 },
    ai_ultra: { shortCap: 250, weekCap: 1500 },
  };

  let lastGeminiPromptTs = 0;

  function syncGeminiMeter(addPrompt = false, hitLimit = false) {
    if (detectProvider() !== 'gemini') return;
    const now = Date.now();
    if (addPrompt && now - lastGeminiPromptTs < 1500) return;
    if (addPrompt) lastGeminiPromptTs = now;

    const pageText = document.body ? document.body.innerText || '' : '';
    const detectedPlan = detectPlanFromText('gemini', pageText) || 'ai_pro';
    const caps = GEMINI_PLAN_CAPS[detectedPlan] || GEMINI_PLAN_CAPS.ai_pro;

    chrome.storage.local.get([GEMINI_LOG_KEY, STORAGE_KEY], (res) => {
      const rawLog = Array.isArray(res[GEMINI_LOG_KEY]) ? res[GEMINI_LOG_KEY] : [];
      const weekLog = rawLog.filter((ts) => typeof ts === 'number' && now - ts < GEMINI_WEEK_MS);
      if (addPrompt) weekLog.push(now);
      const shortLog = weekLog.filter((ts) => now - ts < GEMINI_WINDOW_MS);

      const shortUsed = shortLog.length;
      const weekUsed = weekLog.length;
      const shortRemain = hitLimit ? 0 : clampPct(((caps.shortCap - shortUsed) / caps.shortCap) * 100);
      const weeklyRemain = clampPct(((caps.weekCap - weekUsed) / caps.weekCap) * 100);

      const oldestShort = shortLog.length > 0 ? shortLog[0] : now;
      const shortResetMins = Math.max(1, Math.ceil((oldestShort + GEMINI_WINDOW_MS - now) / 60000));
      const oldestWeek = weekLog.length > 0 ? weekLog[0] : now;
      const weeklyResetHours = Math.max(1, Math.ceil((oldestWeek + GEMINI_WEEK_MS - now) / 3600000));

      const prevSync = res[STORAGE_KEY] || { providers: {}, updatedAt: new Date(now).toISOString() };
      const nowIso = new Date(now).toISOString();
      const nextSync = {
        providers: {
          ...(prevSync.providers || {}),
          gemini: {
            ...(prevSync.providers?.gemini || {}),
            plan: detectedPlan,
            shortRemain,
            weeklyRemain,
            shortResetMins,
            weeklyResetHours,
            shortRawNote: `5h 已发 ${shortUsed}/${caps.shortCap} 次`,
            weeklyRawNote: `本周已发 ${weekUsed}/${caps.weekCap} 次`,
            source: 'gemini_web_meter',
            updatedAt: nowIso,
          },
        },
        updatedAt: nowIso,
      };
      chrome.storage.local.set({ [GEMINI_LOG_KEY]: weekLog, [STORAGE_KEY]: nextSync });
    });
  }

  if (detectProvider() === 'gemini') {
    // Count real prompt submissions (Enter in composer or Send button click)
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        const el = e.target;
        if (el && (el.tagName === 'TEXTAREA' || el.isContentEditable)) {
          const txt = (el.value || el.innerText || '').trim();
          if (txt.length > 0) syncGeminiMeter(true, false);
        }
      }
    }, true);

    document.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('button') : null;
      if (!btn) return;
      const label = (btn.getAttribute('aria-label') || btn.innerText || '').toLowerCase();
      if (/(send|submit|发送|提交)/i.test(label)) {
        syncGeminiMeter(true, false);
      }
    }, true);

    // Sync initial Gemini meter state on page open & watch for limit banners
    setTimeout(() => {
      const txt = (document.body?.innerText || '').toLowerCase();
      const hitLimit = /(reached your limit|you've reached|limit reached|已达到上限|达到使用上限)/i.test(txt);
      syncGeminiMeter(false, hitLimit);
    }, 2000);
  }

  setTimeout(() => scrapeAndPersist(false), 1200);
  setTimeout(() => scrapeAndPersist(false), 3500);
  setInterval(() => scrapeAndPersist(false), 20000);
})();
