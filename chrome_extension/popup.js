const STORAGE_KEY = 'vibequota_sync_data';

const TARGET_URLS = [
  'https://chatgpt.com/codex/settings/usage',
  'https://grok.com/',
  'https://gemini.google.com/app',
];

function formatProviderMetric(item, shortLabel = '5h') {
  if (!item) return '未采集';
  const parts = [];
  if (typeof item.shortRemain === 'number') parts.push(`${shortLabel} ${item.shortRemain}%`);
  if (typeof item.weeklyRemain === 'number') parts.push(`周期 ${item.weeklyRemain}%`);
  return parts.length > 0 ? parts.join(' · ') : '已访问(未见%)';
}

function setStatus(text) {
  const el = document.getElementById('status-line');
  if (el) el.textContent = text;
}

function renderStorage() {
  chrome.storage.local.get([STORAGE_KEY], (res) => {
    const data = res[STORAGE_KEY];
    const providers = data?.providers || {};
    document.getElementById('val-gpt').textContent = formatProviderMetric(providers.gpt, '5h');
    document.getElementById('val-grok').textContent = formatProviderMetric(providers.grok, '2h');
    document.getElementById('val-gemini').textContent = formatProviderMetric(providers.gemini, '5h');

    if (data?.updatedAt) {
      const dt = new Date(data.updatedAt);
      setStatus(`上次真实采集: ${dt.toLocaleTimeString()} · 看板已自动同步`);
    }
  });
}

let lastDiagnostics = [];

async function scanExistingTabs() {
  setStatus('正在扫描已打开的 GPT / Grok / Gemini 页面...');
  lastDiagnostics = [];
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
    setStatus('未检测到已打开的页面，请点击上方按钮一键打开或先在网页中展开用量浮层。');
    return;
  }

  let captured = 0;
  const details = [];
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
        lastDiagnostics.push({ url: tab.url, error: String(err2) });
      }
    }
    if (resp && resp.ok) {
      captured += 1;
      details.push(`${resp.result.provider}:OK`);
      lastDiagnostics.push(resp.result);
    } else if (resp && resp.result) {
      details.push(`${resp.result.provider}:未匹配%`);
      lastDiagnostics.push(resp.result);
    }
  }

  setTimeout(() => {
    renderStorage();
    if (captured > 0) {
      setStatus(`成功提取 ${captured}/${tabs.length} 个标签 (${details.join(', ')})，已推送至看板！`);
    } else {
      setStatus(`扫描了 ${tabs.length} 个标签但未识别到额度 (${details.join(', ')})。可点“复制诊断文本”查看抓取到的原文。`);
    }
  }, 450);
}

async function copyDiagnostics() {
  if (lastDiagnostics.length === 0) {
    await scanExistingTabs();
  }
  chrome.storage.local.get([STORAGE_KEY], async (res) => {
    const dump = JSON.stringify({ storage: res[STORAGE_KEY] || null, scan: lastDiagnostics }, null, 2);
    try {
      await navigator.clipboard.writeText(dump);
      setStatus('已复制诊断信息到剪贴板，直接粘贴发给我即可精准适配！');
    } catch (_e) {
      setStatus('复制失败，请先点击“扫描已开标签”。');
    }
  });
}

function clearPluginCache() {
  chrome.storage.local.remove([STORAGE_KEY], () => {
    renderStorage();
    setStatus('已清空插件缓存，请重新采集真实页面。');
  });
}

async function openAllUsagePages() {
  setStatus('正在打开 Codex / Grok / Gemini 页面...');
  for (let i = 0; i < TARGET_URLS.length; i++) {
    await chrome.tabs.create({ url: TARGET_URLS[i], active: i === 0 });
  }
  setStatus('已打开 3 个标签页：打开对应 Usage 面板后将自动采集并同步至看板。');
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
  document.getElementById('btn-copy-diag').addEventListener('click', copyDiagnostics);
  document.getElementById('btn-clear-cache').addEventListener('click', clearPluginCache);
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes[STORAGE_KEY]) {
    renderStorage();
  }
});
