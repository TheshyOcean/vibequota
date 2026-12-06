const STORAGE_KEY = 'vibequota_sync_data';
const DIAG_KEY = 'vibequota_bg_diagnostics';

let lastScanDiagnostics = [];

function formatProviderMetric(item, shortLabel = '5h') {
  if (!item) return '未采集';
  const parts = [];
  if (item.shortRawNote) parts.push(item.shortRawNote);
  else if (typeof item.shortRemain === 'number') parts.push(`${shortLabel} ${item.shortRemain}%`);
  if (item.weeklyRawNote) parts.push(item.weeklyRawNote);
  else if (typeof item.weeklyRemain === 'number') parts.push(`周 ${item.weeklyRemain}%`);
  return parts.length > 0 ? parts.join(' · ') : '未采集';
}

function setStatus(text) {
  const el = document.getElementById('status-line');
  if (el) el.textContent = text;
}

function renderStorage() {
  chrome.storage.local.get([STORAGE_KEY, DIAG_KEY], (res) => {
    const data = res[STORAGE_KEY];
    const diag = res[DIAG_KEY];
    const providers = data?.providers || {};
    document.getElementById('val-gpt').textContent = formatProviderMetric(providers.gpt, '5h');
    document.getElementById('val-grok').textContent = formatProviderMetric(providers.grok, '周');
    const agyEl = document.getElementById('val-agy');
    if (agyEl) agyEl.textContent = formatProviderMetric(providers.antigravity, 'Gem');
    document.getElementById('val-gemini').textContent = formatProviderMetric(providers.gemini, '5h');

    if (data?.updatedAt) {
      const dt = new Date(data.updatedAt);
      setStatus(`上次真实同步: ${dt.toLocaleTimeString()} · 看板自动实时更新`);
    } else if (diag?.checkedAt) {
      const gErr = diag.gpt?.error ? `GPT(${diag.gpt.error})` : '';
      const xErr = diag.grok?.error ? `Grok(${diag.grok.error})` : '';
      setStatus(`后台拉取提示: ${[gErr, xErr].filter(Boolean).join(' / ') || '请先在浏览器登录账号'}`);
    }
  });
}

async function runZeroTabSync() {
  const btn = document.getElementById('btn-bg-sync');
  if (btn) btn.disabled = true;
  setStatus('正在后台静默直连 ChatGPT / Grok 用量接口（无需开标签）...');
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'VIBEQUOTA_BG_FETCH_NOW' });
    renderStorage();
    if (resp && resp.ok) {
      const okNames = [];
      if (resp.diagnostics?.gpt?.ok) okNames.push('GPT');
      if (resp.diagnostics?.grok?.ok) okNames.push('Grok');
      setStatus(`后台静默同步成功 (${okNames.join(' + ')})！看板已自动更新。`);
    } else {
      const gErr = resp?.diagnostics?.gpt?.error || '';
      const xErr = resp?.diagnostics?.grok?.error || '';
      setStatus(`接口返回异常: ${[gErr, xErr].filter(Boolean).join(' ; ') || '请点“复制接口诊断”查看'}`);
    }
  } catch (err) {
    setStatus(`后台服务调用失败: ${err}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function scanExistingTabs() {
  setStatus('正在扫描已打开的标签页...');
  lastScanDiagnostics = [];
  const tabs = await chrome.tabs.query({
    url: [
      'https://chatgpt.com/*',
      'https://grok.com/*',
      'https://x.com/*',
      'https://gemini.google.com/*',
      'https://aistudio.google.com/*',
    ],
  });

  if (tabs.length === 0) {
    setStatus('当前没有打开相关标签页，可直接点击上方“后台静默刷新”。');
    return;
  }

  let captured = 0;
  for (const tab of tabs) {
    if (!tab.id) continue;
    let resp = null;
    try {
      resp = await chrome.tabs.sendMessage(tab.id, { type: 'VIBEQUOTA_SCRAPE_NOW' });
    } catch (_err) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['content_scraper.js'],
        });
        resp = await chrome.tabs.sendMessage(tab.id, { type: 'VIBEQUOTA_SCRAPE_NOW' });
      } catch (err2) {
        lastScanDiagnostics.push({ url: tab.url, error: String(err2) });
      }
    }
    if (resp && resp.ok) {
      captured += 1;
      lastScanDiagnostics.push(resp.result);
    } else if (resp && resp.result) {
      lastScanDiagnostics.push(resp.result);
    }
  }

  setTimeout(() => {
    renderStorage();
    setStatus(captured > 0 ? `已从 ${captured} 个已开标签页提取并同步数据。` : '已开标签未识别到百分比，建议直接使用上方“后台静默刷新”。');
  }, 400);
}

async function copyDiagnostics() {
  chrome.storage.local.get([STORAGE_KEY, DIAG_KEY], async (res) => {
    const dump = JSON.stringify(
      {
        storage: res[STORAGE_KEY] || null,
        bgDiagnostics: res[DIAG_KEY] || null,
        tabScan: lastScanDiagnostics,
      },
      null,
      2
    );
    try {
      await navigator.clipboard.writeText(dump);
      setStatus('已复制接口诊断 JSON 到剪贴板，粘贴发我即可秒级定位！');
    } catch (_e) {
      setStatus('复制失败，请重试。');
    }
  });
}

function clearPluginCache() {
  chrome.storage.local.remove([STORAGE_KEY, DIAG_KEY], () => {
    renderStorage();
    setStatus('已清空插件缓存。');
  });
}

function exportSyncJson() {
  chrome.storage.local.get([STORAGE_KEY], (res) => {
    const data = res[STORAGE_KEY] || { providers: {}, updatedAt: new Date().toISOString() };
    const exportPayload = {
      type: 'VIBEQUOTA_LIVE_SYNC',
      payload: {
        source: 'chrome_extension_export',
        synced_at: data.updatedAt || new Date().toISOString(),
        providers: data.providers || {},
      },
    };
    const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'vibequota_web_sync.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus('已导出 vibequota_web_sync.json。');
  });
}

document.addEventListener('DOMContentLoaded', () => {
  renderStorage();
  document.getElementById('btn-bg-sync').addEventListener('click', runZeroTabSync);
  document.getElementById('btn-scan-open').addEventListener('click', scanExistingTabs);
  document.getElementById('btn-export').addEventListener('click', exportSyncJson);
  document.getElementById('btn-copy-diag').addEventListener('click', copyDiagnostics);
  document.getElementById('btn-clear-cache').addEventListener('click', clearPluginCache);
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && (changes[STORAGE_KEY] || changes[DIAG_KEY])) {
    renderStorage();
  }
});
