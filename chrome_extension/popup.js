const STORAGE_KEY = 'vibequota_sync_data';

const TARGET_URLS = [
  'https://chatgpt.com/#settings/Usage',
  'https://claude.ai/settings/usage',
  'https://gemini.google.com/app',
];

function formatProviderMetric(item) {
  if (!item) return '未采集';
  const parts = [];
  if (typeof item.shortRemain === 'number') parts.push(`5h ${item.shortRemain}%`);
  if (typeof item.weeklyRemain === 'number') parts.push(`周 ${item.weeklyRemain}%`);
  return parts.length > 0 ? parts.join(' · ') : '已访问';
}

function setStatus(text) {
  const el = document.getElementById('status-line');
  if (el) el.textContent = text;
}

function renderStorage() {
  chrome.storage.local.get([STORAGE_KEY], (res) => {
    const data = res[STORAGE_KEY];
    const providers = data?.providers || {};
    document.getElementById('val-gpt').textContent = formatProviderMetric(providers.gpt);
    document.getElementById('val-claude').textContent = formatProviderMetric(providers.claude);
    document.getElementById('val-gemini').textContent = formatProviderMetric(providers.gemini);

    if (data?.updatedAt) {
      const dt = new Date(data.updatedAt);
      setStatus(`上次采集: ${dt.toLocaleTimeString()} · 打开本地看板将自动同步`);
    }
  });
}

async function scanExistingTabs() {
  setStatus('正在扫描已打开的三家 Usage 页面...');
  const tabs = await chrome.tabs.query({
    url: [
      'https://chatgpt.com/*',
      'https://claude.ai/*',
      'https://gemini.google.com/*',
    ],
  });

  if (tabs.length === 0) {
    setStatus('未检测到已打开的三家页面，请点击上方按钮一键打开。');
    return;
  }

  let captured = 0;
  for (const tab of tabs) {
    if (!tab.id) continue;
    try {
      const resp = await chrome.tabs.sendMessage(tab.id, { type: 'VIBEQUOTA_SCRAPE_NOW' });
      if (resp && resp.ok) captured += 1;
    } catch (_err) {
      // Content script may not be loaded yet if tab was opened before extension install
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['content_scraper.js'],
        });
        const resp2 = await chrome.tabs.sendMessage(tab.id, { type: 'VIBEQUOTA_SCRAPE_NOW' });
        if (resp2 && resp2.ok) captured += 1;
      } catch (_err2) {
        /* ignore restricted tab */
      }
    }
  }

  setTimeout(() => {
    renderStorage();
    setStatus(`扫描完成，成功提取 ${captured} / ${tabs.length} 个标签页的额度信息。`);
  }, 400);
}

async function openAllUsagePages() {
  setStatus('正在打开 ChatGPT / Claude / Gemini Usage 页面...');
  for (const url of TARGET_URLS) {
    await chrome.tabs.create({ url, active: false });
  }
  setStatus('已打开 3 个页面，待页面加载完毕后将自动采集并同步至看板。');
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
    setStatus('已导出 vibequota_web_sync.json，可在看板“爬虫脚本与同步”页导入。');
  });
}

document.addEventListener('DOMContentLoaded', () => {
  renderStorage();
  document.getElementById('btn-open-all').addEventListener('click', openAllUsagePages);
  document.getElementById('btn-scan-open').addEventListener('click', scanExistingTabs);
  document.getElementById('btn-export').addEventListener('click', exportSyncJson);
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes[STORAGE_KEY]) {
    renderStorage();
  }
});
