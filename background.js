// ============================================================
// Bookmark Scrub — Service Worker (Manifest V3)
// ============================================================
// Responsibilities:
//  - Read the bookmark tree via chrome.bookmarks
//  - Check URLs with fetch() in controlled batches
//  - Classify results (404, 502, redirects, etc.)
//  - Detect duplicates by normalizing URLs
//  - Delete selected bookmarks
// ============================================================

import {
  flattenBookmarks,
  extractFolders,
  classifyStatus,
  classifyFetchError,
  normalizeUrl,
  findDuplicates,
} from './lib/logic.js';

const CONFIG = {
  BATCH_SIZE: 8,
  DELAY_BETWEEN_BATCHES_MS: 800,
  REQUEST_TIMEOUT_MS: 12000,
};

// -----------------------------------------------------------
// Escaneo activo (corre mientras el popup esté abierto)
// -----------------------------------------------------------
let scanState = {
  running: false,
  cancelled: false,
  completed: false,
  total: 0,
  checked: 0,
  results: [],
  currentBatch: 0,
};

// -----------------------------------------------------------
// URL checker
// -----------------------------------------------------------

async function checkUrl(url) {
  // Primero validamos que la URL sea parseable
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { url, status: 0, type: 'invalid_url', label: 'URL mal formada', severity: 3, icon: '📛' };
  }

  // Solo protocolos http/https
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { url, status: 0, type: 'skipped', label: `Protocolo ignorado: ${parsed.protocol}`, severity: 0, icon: '⏭️' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.REQUEST_TIMEOUT_MS);

  try {
    let response = await fetch(url, {
      method: 'HEAD',
      signal: controller.signal,
      redirect: 'follow',
    });
    clearTimeout(timer);

    const result = classifyStatus(
      response.status,
      response.url,
      url
    );
    return { url, status: response.status, ...result };
  } catch (headErr) {
    clearTimeout(timer);

    // Fallback: GET con Range mínimo para minimizar transferencia
    try {
      const c2 = new AbortController();
      const t2 = setTimeout(() => c2.abort(), CONFIG.REQUEST_TIMEOUT_MS);
      const response = await fetch(url, {
        method: 'GET',
        signal: c2.signal,
        redirect: 'follow',
        headers: { Range: 'bytes=0-0' },
      });
      clearTimeout(t2);

      const result = classifyStatus(
        response.status,
        response.url,
        url
      );
      return { url, status: response.status, ...result };
    } catch (getErr) {
      // Error completo — lo clasificamos
      return { url, status: 0, ...classifyFetchError(getErr) };
    }
  }
}

// -----------------------------------------------------------
// Batch processing
// -----------------------------------------------------------

async function processInBatches(bookmarks, onProgress) {
  scanState.results = [];
  scanState.total = bookmarks.length;
  scanState.checked = 0;
  scanState.running = true;
  scanState.cancelled = false;
  scanState.completed = false;

  for (let i = 0; i < bookmarks.length; i += CONFIG.BATCH_SIZE) {
    if (scanState.cancelled) {
      scanState.running = false;
      onProgress();
      return;
    }

    const batch = bookmarks.slice(i, i + CONFIG.BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map((bm) =>
        checkUrl(bm.url).then((r) => ({
          ...r,
          bookmarkId: bm.id,
          title: bm.title,
          path: bm.path,
        }))
      )
    );

    scanState.results.push(...batchResults);
    scanState.checked += batch.length;
    scanState.currentBatch++;

    onProgress();

    if (i + CONFIG.BATCH_SIZE < bookmarks.length) {
      await new Promise((r) => setTimeout(r, CONFIG.DELAY_BETWEEN_BATCHES_MS));
    }
  }

  scanState.running = false;
  scanState.completed = true;

  // Al finalizar, detectamos duplicados
  const tree = await chrome.bookmarks.getTree();
  const allBookmarks = flattenBookmarks(tree);
  const duplicates = findDuplicates(allBookmarks);

  await chrome.storage.local.set({
    scrubScanResults: scanState.results,
    scrubScanMeta: {
      total: scanState.total,
      checked: scanState.checked,
      completed: true,
      timestamp: Date.now(),
    },
    scrubDuplicates: duplicates,
  });

  onProgress(true);
}

// -----------------------------------------------------------
// Sistema de mensajes (popup ↔ service worker)
// -----------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.action) {
    case 'getBookmarks': {
      chrome.bookmarks.getTree().then((tree) => {
        const bookmarks = flattenBookmarks(tree);
        const folders = extractFolders(tree);
        sendResponse({ success: true, bookmarks, folders });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true; // canal asíncrono
    }

    case 'getStats': {
      // Resumen rápido: total de marcadores, carpetas, etc.
      chrome.bookmarks.getTree().then((tree) => {
        const bookmarks = flattenBookmarks(tree);
        sendResponse({ success: true, total: bookmarks.length });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;
    }

    case 'startScan': {
      if (scanState.running) {
        sendResponse({ success: false, error: 'Ya hay un scan en ejecución' });
        return true;
      }

      chrome.bookmarks.getTree().then(async (tree) => {
        let bookmarks = flattenBookmarks(tree);

        // Si nos pasan bookmarkIds, escaneamos solo esos
        if (message.bookmarkIds && message.bookmarkIds.length > 0) {
          const idSet = new Set(message.bookmarkIds);
          bookmarks = bookmarks.filter((bm) => idSet.has(bm.id));
        }

        sendResponse({ success: true, total: bookmarks.length });

        // Procesamos sin await para no bloquear el response
        processInBatches(bookmarks, (completed) => {
          broadcastProgress(completed);
        });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;
    }

    case 'getScanProgress': {
      sendResponse({
        running: scanState.running,
        total: scanState.total,
        checked: scanState.checked,
        results: scanState.results,
        completed: scanState.completed,
      });
      return false;
    }

    case 'cancelScan': {
      scanState.cancelled = true;
      sendResponse({ success: true });
      return false;
    }

    case 'deleteBookmarks': {
      (async () => {
        try {
          let deleted = 0;
          const errors = [];
          for (const id of message.ids) {
            try {
              await chrome.bookmarks.remove(id);
              deleted++;
            } catch (e) {
              errors.push({ id, error: e.message });
            }
          }
          sendResponse({ success: true, deleted, errors });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'deleteDuplicates': {
      // message.groups: array de { keepId, removeIds }
      (async () => {
        try {
          let deleted = 0;
          const errors = [];
          for (const group of message.groups) {
            // Solo borramos los duplicados, no el que se conserva
            for (const id of group.removeIds) {
              try {
                await chrome.bookmarks.remove(id);
                deleted++;
              } catch (e) {
                errors.push({ id, error: e.message });
              }
            }
          }
          sendResponse({ success: true, deleted, errors });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'getDuplicates': {
      chrome.storage.local.get('scrubDuplicates').then((data) => {
        sendResponse({ success: true, duplicates: data.scrubDuplicates || [] });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;
    }
  }
});

// -----------------------------------------------------------
// Broadcast de progreso al popup
// -----------------------------------------------------------

function broadcastProgress(completed) {
  chrome.runtime.sendMessage({
    action: completed ? 'scanComplete' : 'scanProgress',
    total: scanState.total,
    checked: scanState.checked,
    results: scanState.results,
    running: scanState.running,
    completed: !!completed,
  }).catch(() => {
    // El popup puede estar cerrado — es esperable
  });
}

// -----------------------------------------------------------
// Recuperar estado cacheado al arrancar
// -----------------------------------------------------------

chrome.runtime.onStartup.addListener(async () => {
  const cached = await chrome.storage.local.get([
    'scrubScanResults',
    'scrubScanMeta',
    'scrubDuplicates',
  ]);
  if (cached.scrubScanResults) {
    scanState.results = cached.scrubScanResults;
    scanState.total = cached.scrubScanMeta?.total || 0;
    scanState.checked = cached.scrubScanMeta?.checked || 0;
    scanState.completed = cached.scrubScanMeta?.completed || false;
  }
});

// También corre cuando se instala/recarga la extensión
chrome.runtime.onInstalled.addListener(async () => {
  const cached = await chrome.storage.local.get([
    'scrubScanResults',
    'scrubScanMeta',
    'scrubDuplicates',
  ]);
  if (cached.scrubScanResults) {
    scanState.results = cached.scrubScanResults;
    scanState.total = cached.scrubScanMeta?.total || 0;
    scanState.checked = cached.scrubScanMeta?.checked || 0;
    scanState.completed = cached.scrubScanMeta?.completed || false;
  }
});
