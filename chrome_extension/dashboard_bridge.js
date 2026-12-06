(() => {
  const STORAGE_KEY = 'vibequota_sync_data';

  function isVibeQuotaPage() {
    return Boolean(
      document.getElementById('vibequota-app') ||
      (document.title && document.title.toLowerCase().includes('vibequota'))
    );
  }

  function emitToDashboard(syncData) {
    if (!isVibeQuotaPage()) return;
    if (!syncData || !syncData.providers || Object.keys(syncData.providers).length === 0) {
      window.postMessage(
        {
          type: 'VIBEQUOTA_EXTENSION_READY',
          payload: { source: 'chrome_extension', synced_at: syncData?.updatedAt || null },
        },
        '*'
      );
      return;
    }

    window.postMessage(
      {
        type: 'VIBEQUOTA_LIVE_SYNC',
        payload: {
          source: 'chrome_extension',
          synced_at: syncData.updatedAt || new Date().toISOString(),
          providers: syncData.providers,
          ...(syncData.crawler ? { crawler: syncData.crawler } : {}),
        },
      },
      '*'
    );
  }

  function pushLatestFromStorage() {
    if (!isVibeQuotaPage()) return;
    chrome.storage.local.get([STORAGE_KEY], (res) => {
      emitToDashboard(res[STORAGE_KEY] || null);
    });
  }

  function requestZeroTabRefresh() {
    if (!isVibeQuotaPage()) return;
    try {
      chrome.runtime.sendMessage({ type: 'VIBEQUOTA_BG_FETCH_NOW' }, (resp) => {
        if (chrome.runtime.lastError) return;
        if (resp && resp.providers && Object.keys(resp.providers).length > 0) {
          emitToDashboard({ providers: resp.providers, crawler: resp.crawler || null, updatedAt: resp.updatedAt });
        } else {
          pushLatestFromStorage();
        }
      });
    } catch (_err) {
      pushLatestFromStorage();
    }
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes[STORAGE_KEY]) {
      emitToDashboard(changes[STORAGE_KEY].newValue);
    }
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data) return;
    if (event.data.type === 'VIBEQUOTA_PING_EXTENSION') {
      requestZeroTabRefresh();
    }
  });

  // Automatically push cached data immediately, then silently fetch fresh real API quotas with zero tabs opened!
  setTimeout(() => {
    pushLatestFromStorage();
    requestZeroTabRefresh();
  }, 250);
})();
