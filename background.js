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
  buildBookmarkBackupHtml,
} from './lib/logic.js';

const CONFIG = {
  BATCH_SIZE: 8,
  DELAY_BETWEEN_BATCHES_MS: 800,
  REQUEST_TIMEOUT_MS: 12000,
};

const UNDO_STACK_KEY = 'scrubUndoStack';
const UNDO_LIMIT = 10;
const RECOVERED_FOLDER_TITLE = 'Bookmark Scrub - Recuperados';

// -----------------------------------------------------------
// Escaneo activo (corre mientras el popup esté abierto)
// -----------------------------------------------------------
let scanState = {
  running: false,
  paused: false,
  cancelled: false,
  completed: false,
  total: 0,
  checked: 0,
  results: [],
  currentBatch: 0,
};

class OfflineError extends Error {
  constructor() {
    super('Offline');
    this.name = 'OfflineError';
  }
}

function isOnline() {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

// -----------------------------------------------------------
// URL checker
// -----------------------------------------------------------

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, {
      ...options,
      credentials: 'omit',
      signal: controller.signal,
      redirect: 'follow',
    });
  } finally {
    clearTimeout(timer);
  }
}

async function cancelResponseBody(response) {
  try {
    if (response && response.body && typeof response.body.cancel === 'function') {
      await response.body.cancel();
    }
  } catch {
    // Body may already be closed or locked.
  }
}

async function checkUrl(url) {
  // Validate the URL first.
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { url, status: 0, type: 'invalid_url', label: 'URL mal formada', severity: 3, icon: '📛' };
  }

  // Only http/https protocols are checked.
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { url, status: 0, type: 'skipped', label: `Protocolo ignorado: ${parsed.protocol}`, severity: 0, icon: '⏭️' };
  }

  if (!isOnline()) throw new OfflineError();

  let headStatus = null;
  let headFinalUrl = url;
  let headFailed = false;

  try {
    const response = await fetchWithTimeout(url, { method: 'HEAD' });
    headStatus = response.status;
    headFinalUrl = response.url || url;
    await cancelResponseBody(response);
  } catch {
    if (!isOnline()) throw new OfflineError();
    headFailed = true;
  }

  // A 2xx HEAD response is enough; no GET confirmation needed.
  if (!headFailed && headStatus >= 200 && headStatus < 300) {
    const result = classifyStatus(headStatus, headFinalUrl, url);
    return { url, status: headStatus, ...result };
  }

  // Any HEAD response other than 2xx (or a failed HEAD) must be confirmed with GET.
  if (!isOnline()) throw new OfflineError();

  let response;
  try {
    response = await fetchWithTimeout(url, { method: 'GET' });
  } catch (getErr) {
    if (!isOnline()) throw new OfflineError();
    return { url, status: 0, ...classifyFetchError(getErr) };
  }

  const status = response.status;
  const finalUrl = response.url || url;
  await cancelResponseBody(response);
  const result = classifyStatus(status, finalUrl, url);
  return { url, status, ...result };
}

// -----------------------------------------------------------
// Deletion snapshots and undo
// -----------------------------------------------------------

function protectDuplicateGroups(tree, requestedIds, keepIds = []) {
  const allBookmarks = flattenBookmarks(tree);
  const idSet = new Set(requestedIds.map(String));
  const keepSet = new Set(keepIds.map(String));
  const skipped = [];

  // A bookmark explicitly marked as "keep" must never be deleted.
  for (const keepId of keepSet) {
    if (idSet.has(keepId)) {
      idSet.delete(keepId);
      skipped.push({ id: keepId, reason: 'keep' });
    }
  }

  // Never remove every copy in a duplicate group.
  for (const group of findDuplicates(allBookmarks)) {
    const memberIds = group.bookmarks.map((b) => String(b.id));
    if (memberIds.length < 2) continue;
    const survivors = memberIds.filter((id) => !idSet.has(id));
    if (survivors.length === 0) {
      const preferred = memberIds.find((id) => keepSet.has(id)) || memberIds[0];
      idSet.delete(preferred);
      skipped.push({ id: preferred, reason: 'duplicate_group' });
    }
  }

  return { ids: [...idSet], skipped };
}

async function deleteBookmarksWithUndo({ ids = [], keepIds = [] } = {}) {
  let tree;
  try {
    tree = await chrome.bookmarks.getTree();
  } catch (err) {
    return { success: false, error: err.message };
  }

  const allBookmarks = flattenBookmarks(tree);
  const byId = new Map(allBookmarks.map((b) => [String(b.id), b]));
  const requested = (ids || []).map(String);
  const { ids: allowedIds, skipped } = protectDuplicateGroups(tree, requested, keepIds);
  const errors = [];
  const targets = [];

  for (const id of allowedIds) {
    const bookmark = byId.get(id);
    if (bookmark) {
      targets.push(bookmark);
    } else {
      errors.push({ id, error: 'Marcador no encontrado' });
    }
  }

  if (targets.length === 0) {
    return { success: true, deleted: 0, errors, skipped };
  }

  const snapshot = {
    id: `undo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: Date.now(),
    items: targets.map((b) => ({
      id: b.id,
      title: b.rawTitle ?? b.title,
      url: b.url,
      parentId: b.parentId,
      index: b.index,
      folderPath: b.folderPath || [],
    })),
  };

  try {
    const stored = await chrome.storage.local.get(UNDO_STACK_KEY);
    const stack = Array.isArray(stored[UNDO_STACK_KEY]) ? stored[UNDO_STACK_KEY] : [];
    stack.push(snapshot);
    await chrome.storage.local.set({ [UNDO_STACK_KEY]: stack.slice(-UNDO_LIMIT) });
  } catch (err) {
    // If the snapshot cannot be saved, delete nothing.
    return {
      success: false,
      error: `No se pudo guardar el respaldo antes de eliminar: ${err.message}`,
    };
  }

  let deleted = 0;
  for (const item of snapshot.items) {
    try {
      await chrome.bookmarks.remove(item.id);
      deleted++;
    } catch (e) {
      errors.push({ id: item.id, error: e.message });
    }
  }

  return { success: true, deleted, errors, skipped };
}

function findFolderInTree(tree, folderId) {
  const target = String(folderId);
  let found = null;
  function walk(node) {
    if (found) return;
    if (String(node.id) === target && Array.isArray(node.children)) {
      found = node;
      return;
    }
    if (node.children) {
      for (const child of node.children) walk(child);
    }
  }
  for (const root of tree) walk(root);
  return found;
}

function findFolderByTitle(tree, title) {
  let found = null;
  function walk(node) {
    if (found) return;
    if (Array.isArray(node.children) && node.title === title) {
      found = node;
      return;
    }
    if (node.children) {
      for (const child of node.children) walk(child);
    }
  }
  for (const root of tree) walk(root);
  return found;
}

async function ensureRecoveredFolder(tree) {
  const existing = findFolderByTitle(tree, RECOVERED_FOLDER_TITLE);
  if (existing) return existing.id;

  const rootChildren = tree[0]?.children || [];
  const parent = rootChildren.find((node) => String(node.id) === '2' && node.children)
    || rootChildren.find((node) => node.children);
  if (!parent) {
    throw new Error('No se encontró una carpeta raíz para recuperar marcadores');
  }
  const created = await chrome.bookmarks.create({
    parentId: parent.id,
    title: RECOVERED_FOLDER_TITLE,
  });
  return created.id;
}

async function undoLastDeletion() {
  let stack;
  try {
    const stored = await chrome.storage.local.get(UNDO_STACK_KEY);
    stack = Array.isArray(stored[UNDO_STACK_KEY]) ? stored[UNDO_STACK_KEY] : [];
  } catch (err) {
    return { success: false, error: err.message };
  }

  if (stack.length === 0) {
    return { success: false, error: 'No hay eliminaciones para deshacer' };
  }

  const entry = stack[stack.length - 1];
  const remaining = stack.slice(0, -1);
  let tree = await chrome.bookmarks.getTree();
  const existingIds = new Set(flattenBookmarks(tree).map((b) => String(b.id)));
  let recoveredFolderId = null;
  let restored = 0;
  const errors = [];

  const items = [...(entry.items || [])].sort((a, b) => {
    const parentCompare = String(a.parentId).localeCompare(String(b.parentId));
    if (parentCompare !== 0) return parentCompare;
    return (a.index ?? 0) - (b.index ?? 0);
  });

  for (const item of items) {
    if (existingIds.has(String(item.id))) continue;

    let parentId = String(item.parentId);
    let index = item.index;
    const parentFolder = findFolderInTree(tree, parentId);

    if (!parentFolder) {
      try {
        if (!recoveredFolderId) {
          recoveredFolderId = await ensureRecoveredFolder(tree);
          tree = await chrome.bookmarks.getTree();
        }
        parentId = recoveredFolderId;
        index = undefined;
      } catch (err) {
        errors.push({ id: item.id, error: err.message });
        continue;
      }
    }

    try {
      const created = await chrome.bookmarks.create({
        parentId,
        title: item.title || '',
        url: item.url,
        ...(index !== undefined ? { index } : {}),
      });
      restored++;
      existingIds.add(String(created.id));
    } catch (err) {
      // If the original folder disappeared meanwhile, fall back to the recovered folder.
      if (parentFolder) {
        try {
          tree = await chrome.bookmarks.getTree();
          if (!recoveredFolderId) {
            recoveredFolderId = await ensureRecoveredFolder(tree);
            tree = await chrome.bookmarks.getTree();
          }
          const created = await chrome.bookmarks.create({
            parentId: recoveredFolderId,
            title: item.title || '',
            url: item.url,
          });
          restored++;
          existingIds.add(String(created.id));
          continue;
        } catch (fallbackErr) {
          errors.push({ id: item.id, error: fallbackErr.message });
          continue;
        }
      }
      errors.push({ id: item.id, error: err.message });
    }
  }

  try {
    await chrome.storage.local.set({ [UNDO_STACK_KEY]: remaining });
  } catch (err) {
    errors.push({ id: 'storage', error: err.message });
  }

  return { success: true, restored, errors };
}

// -----------------------------------------------------------
// Batch processing
// -----------------------------------------------------------

async function processInBatches(bookmarks, onProgress) {
  scanState.results = [];
  scanState.total = bookmarks.length;
  scanState.checked = 0;
  scanState.running = true;
  scanState.paused = false;
  scanState.cancelled = false;
  scanState.completed = false;

  for (let i = 0; i < bookmarks.length; i += CONFIG.BATCH_SIZE) {
    if (scanState.cancelled) {
      scanState.running = false;
      onProgress();
      return;
    }
    if (!isOnline()) {
      // Pause instead of marking links as failed while offline.
      scanState.running = false;
      scanState.paused = true;
      onProgress();
      return;
    }

    const batch = bookmarks.slice(i, i + CONFIG.BATCH_SIZE);
    let batchResults;
    try {
      batchResults = await Promise.all(
        batch.map((bm) =>
          checkUrl(bm.url).then((r) => ({
            ...r,
            bookmarkId: bm.id,
            title: bm.title,
            path: bm.path,
          }))
        )
      );
    } catch (err) {
      if (err instanceof OfflineError) {
        scanState.running = false;
        scanState.paused = true;
        onProgress();
        return;
      }
      throw err;
    }

    scanState.results.push(...batchResults);
    scanState.checked += batch.length;
    scanState.currentBatch++;

    onProgress();

    if (i + CONFIG.BATCH_SIZE < bookmarks.length) {
      await new Promise((r) => setTimeout(r, CONFIG.DELAY_BETWEEN_BATCHES_MS));
    }
  }

  scanState.running = false;
  scanState.paused = false;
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
        paused: scanState.paused,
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
          const result = await deleteBookmarksWithUndo({ ids: message.ids || [] });
          sendResponse(result);
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'deleteDuplicates': {
      // message.groups: array of { keepId, removeIds }
      (async () => {
        try {
          const groups = message.groups || [];
          const ids = groups.flatMap((group) => group.removeIds || []);
          const keepIds = groups.map((group) => group.keepId).filter(Boolean);
          const result = await deleteBookmarksWithUndo({ ids, keepIds });
          sendResponse(result);
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'exportBackup': {
      (async () => {
        try {
          const tree = await chrome.bookmarks.getTree();
          const html = buildBookmarkBackupHtml(tree);
          const stamp = new Date().toISOString().slice(0, 10);
          sendResponse({
            success: true,
            html,
            filename: `bookmark-scrub-backup-${stamp}.html`,
          });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'undoLastDeletion': {
      (async () => {
        try {
          const result = await undoLastDeletion();
          sendResponse(result);
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'getUndoStatus': {
      chrome.storage.local.get(UNDO_STACK_KEY).then((data) => {
        const stack = Array.isArray(data[UNDO_STACK_KEY]) ? data[UNDO_STACK_KEY] : [];
        sendResponse({ success: true, canUndo: stack.length > 0, count: stack.length });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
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
    paused: scanState.paused,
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
