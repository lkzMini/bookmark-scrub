// ============================================================
// Bookmark Scrub — Service Worker (Manifest V3)
// ============================================================
// Se encarga de:
//  - Leer el árbol de marcadores via chrome.bookmarks API
//  - Checkear URLs con fetch() en batches controlados
//  - Clasificar resultados (404, 502, redirect, etc.)
//  - Detectar duplicados normalizando URLs
//  - Eliminar marcadores seleccionados
// ============================================================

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
// Utilidades del árbol de marcadores
// -----------------------------------------------------------

function flattenBookmarks(nodes) {
  const bookmarks = [];
  function walk(node, path) {
    const currentPath = node.title
      ? [...path, node.title]
      : path;
    if (node.url) {
      bookmarks.push({
        id: node.id,
        parentId: node.parentId,
        title: node.title || '(sin título)',
        url: node.url,
        dateAdded: node.dateAdded,
        path: currentPath,
      });
    }
    if (node.children) {
      for (const child of node.children) {
        walk(child, currentPath);
      }
    }
  }
  for (const root of nodes) walk(root, []);
  return bookmarks;
}

function extractFolders(nodes) {
  const folders = [];
  function walk(node, path) {
    const currentPath = node.title ? [...path, node.title] : path;
    if (node.children && node.title) {
      folders.push({ id: node.id, title: node.title, path: currentPath });
      for (const child of node.children) walk(child, currentPath);
    } else if (node.children) {
      for (const child of node.children) walk(child, path);
    }
  }
  for (const root of nodes) walk(root, []);
  return folders;
}

// -----------------------------------------------------------
// Clasificador de estados HTTP y errores de red
// -----------------------------------------------------------

function classifyStatus(status, finalUrl, originalUrl) {
  const urlChanged = finalUrl !== originalUrl;

  if (status >= 200 && status < 300) {
    if (urlChanged) {
      // fetch siguió la redirección automática hasta un 200
      return {
        type: 'redirected',
        label: 'Redirige (→ 200)',
        severity: 1,
        icon: '🔀',
        newUrl: finalUrl,
      };
    }
    return { type: 'ok', label: 'OK', severity: 0, icon: '✅' };
  }
  if (status === 301 || status === 302 || status === 307 || status === 308) {
    return {
      type: 'redirected',
      label: `Redirige (${status})`,
      severity: 1,
      icon: '🔀',
      newUrl: urlChanged ? finalUrl : null,
    };
  }
  if (status === 401) return { type: 'auth_required', label: 'Requiere auth (401)', severity: 2, icon: '🔒' };
  if (status === 403) return { type: 'forbidden', label: 'Prohibido (403)', severity: 2, icon: '🚫' };
  if (status === 404) return { type: 'not_found', label: 'No existe (404)', severity: 3, icon: '💀' };
  if (status === 410) return { type: 'gone', label: 'Eliminado (410)', severity: 3, icon: '💀' };
  if (status === 429) return { type: 'rate_limited', label: 'Rate limited (429)', severity: 1, icon: '⏳' };
  if (status >= 500 && status < 600) {
    return { type: 'server_error', label: `Error servidor (${status})`, severity: 2, icon: '⚠️' };
  }
  return { type: 'unknown', label: `Código ${status}`, severity: 1, icon: '❓' };
}

function classifyFetchError(error) {
  const msg = error.message || '';
  if (error.name === 'AbortError' || /timed? ?out/i.test(msg) || msg.includes('TIMED_OUT') || msg.includes('net::ERR_TIMED_OUT')) {
    return { type: 'timeout', label: 'Timeout', severity: 2, icon: '⏰' };
  }
  if (msg.includes('NAME_NOT_RESOLVED') || msg.includes('DNS')) {
    return { type: 'dns_failure', label: 'DNS no resuelve', severity: 3, icon: '🌐' };
  }
  if (msg.includes('CERT') || msg.includes('SSL') || msg.includes('SECURE') || msg.includes('CERT_AUTHORITY_INVALID')) {
    return { type: 'ssl_error', label: 'Error SSL', severity: 2, icon: '🔐' };
  }
  if (msg.includes('CONNECTION_REFUSED') || msg.includes('ERR_CONNECTION_REFUSED')) {
    return { type: 'connection_refused', label: 'Conexión rechazada', severity: 3, icon: '🚫' };
  }
  if (msg.includes('CONNECTION_RESET') || msg.includes('ERR_CONNECTION_RESET')) {
    return { type: 'connection_reset', label: 'Conexión reseteada', severity: 2, icon: '🔌' };
  }
  if (msg.includes('INVALID_URL')) {
    return { type: 'invalid_url', label: 'URL inválida', severity: 3, icon: '📛' };
  }
  if (msg.includes('Failed to fetch') || msg.includes('ERR_FAILED') || msg.includes('ERR_EMPTY_RESPONSE')) {
    return { type: 'network_error', label: 'Error de red', severity: 2, icon: '🌐' };
  }
  if (msg.includes('ERR_INTERNET_DISCONNECTED')) {
    return { type: 'no_internet', label: 'Sin internet', severity: 1, icon: '📡' };
  }
  return { type: 'unknown_error', label: 'Error desconocido', severity: 2, icon: '❓' };
}

// -----------------------------------------------------------
// Checkeo individual de URL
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
// Detección de duplicados
// -----------------------------------------------------------

function normalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    let host = u.hostname
      .replace(/^www\./i, '')
      .toLowerCase();
    // Preferimos https como canonical
    const protocol = 'https';
    const path = u.pathname.replace(/\/$/, '') || '/';
    return `${protocol}://${host}${path}${u.search}`;
  } catch {
    return rawUrl.toLowerCase().trim();
  }
}

function findDuplicates(allBookmarks) {
  const map = new Map();

  for (const bm of allBookmarks) {
    const key = normalizeUrl(bm.url);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(bm);
  }

  const groups = [];
  for (const [normalized, items] of map) {
    if (items.length > 1) {
      groups.push({
        normalizedUrl: normalized,
        count: items.length,
        bookmarks: items,
        // El primero en orden de creación es el "original"
      });
    }
  }

  return groups.sort((a, b) => b.count - a.count);
}

// -----------------------------------------------------------
// Procesamiento batch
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
