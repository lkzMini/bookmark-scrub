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
  findDuplicates,
  buildBookmarkBackupHtml,
  allBookmarksConfirmedDead,
  resultLabel,
  SCAN_SCHEMA_VERSION,
} from './lib/logic.js';
import { t } from './lib/i18n.js';

const CONFIG = {
  BATCH_SIZE: 8,
  DELAY_BETWEEN_BATCHES_MS: 800,
  REQUEST_TIMEOUT_MS: 12000,
};

const UNDO_STACK_KEY = 'scrubUndoStack';
const UNDO_LIMIT = 10;
// Earlier versions always created the recovery folder with this Spanish name.
const LEGACY_RECOVERED_FOLDER_TITLE = 'Bookmark Scrub - Recuperados';

function recoveredFolderTitles() {
  return [...new Set([t('recoveredFolderTitle'), LEGACY_RECOVERED_FOLDER_TITLE])];
}

function localizeResult(result) {
  return { ...result, label: resultLabel(result, t) };
}

const SCAN_ORIGINS = ['http://*/*', 'https://*/*'];
const PENDING_SCAN_KEY = 'scrubPendingScanRequest';
const PENDING_SCAN_TTL_MS = 2 * 60 * 1000;

// -----------------------------------------------------------
// Persistent scan state (survives service worker restarts)
// -----------------------------------------------------------
const SCAN_STATE_KEY = 'scrubScanState';
const SCAN_ALARM_NAME = 'scrubScanResume';
const RESUME_ALARM_MINUTES = 0.5;

let scanState = {
  status: 'idle', // idle | running | paused | cancelled | completed
  queue: [],
  nextIndex: 0,
  total: 0,
  checked: 0,
  results: [],
  duplicates: [],
  currentBatch: 0,
  scanId: null,
  pausedReason: null, // offline | permission
  schemaVersion: SCAN_SCHEMA_VERSION,
};

function emptyScanState() {
  return {
    status: 'idle',
    queue: [],
    nextIndex: 0,
    total: 0,
    checked: 0,
    results: [],
    duplicates: [],
    currentBatch: 0,
    scanId: null,
    pausedReason: null,
    schemaVersion: SCAN_SCHEMA_VERSION,
  };
}

let scanInitPromise = null;
let scanRunPromise = null;
let cancelRequested = false;
let scanControlChain = Promise.resolve();

function withScanControl(fn) {
  const next = scanControlChain.then(() => fn(), () => fn());
  scanControlChain = next.catch(() => {});
  return next;
}

// Deletions and undos must never overlap.
let operationQueue = Promise.resolve();

function enqueueOperation(task) {
  const run = operationQueue.then(task, task);
  operationQueue = run.then(() => undefined, () => undefined);
  return run;
}

function isScanRunningOrPaused() {
  return scanState.status === 'running' || scanState.status === 'paused';
}

function dedupeResultsById(results) {
  const byId = new Map();
  for (const result of Array.isArray(results) ? results : []) {
    if (!result || result.bookmarkId == null) continue;
    byId.set(String(result.bookmarkId), result);
  }
  return [...byId.values()];
}

class OfflineError extends Error {
  constructor() {
    super('Offline');
    this.name = 'OfflineError';
  }
}

class PermissionError extends Error {
  constructor() {
    super('Permission required');
    this.name = 'PermissionError';
  }
}

function isOnline() {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

async function hasScanPermission() {
  try {
    if (typeof chrome === 'undefined' || !chrome.permissions?.contains) return true;
    return Boolean(await chrome.permissions.contains({ origins: SCAN_ORIGINS }));
  } catch {
    return false;
  }
}

async function storePendingScanRequest(bookmarkIds) {
  const now = Date.now();
  const pending = {
    requestedAt: now,
    expiresAt: now + PENDING_SCAN_TTL_MS,
  };
  if (Array.isArray(bookmarkIds) && bookmarkIds.length > 0) {
    pending.bookmarkIds = bookmarkIds;
  }
  await chrome.storage.local.set({ [PENDING_SCAN_KEY]: pending });
  return pending;
}

async function takeValidPendingScanRequest() {
  let pending;
  try {
    const stored = await chrome.storage.local.get(PENDING_SCAN_KEY);
    pending = stored[PENDING_SCAN_KEY];
  } catch {
    return null;
  }
  if (!pending || typeof pending !== 'object') return null;
  const expiresAt = Number(pending.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    try {
      await chrome.storage.local.remove(PENDING_SCAN_KEY);
    } catch {
      // The expired flag is ignored even if cleanup fails.
    }
    return null;
  }
  // Consume the flag before starting so a scan can never start twice.
  try {
    await chrome.storage.local.remove(PENDING_SCAN_KEY);
  } catch {
    return null;
  }
  return pending;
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
  if (!(await hasScanPermission())) throw new PermissionError();

  // Validate the URL first.
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return {
      url,
      status: 0,
      type: 'invalid_url',
      labelKey: 'labelMalformedUrl',
      labelParams: [],
      ...localizeResult({ labelKey: 'labelMalformedUrl', labelParams: [] }),
      severity: 3,
      icon: '📛',
    };
  }

  // Only http/https protocols are checked.
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    const skipped = {
      labelKey: 'labelSkippedProtocol',
      labelParams: [parsed.protocol],
    };
    return {
      url,
      status: 0,
      type: 'skipped',
      ...skipped,
      ...localizeResult(skipped),
      severity: 0,
      icon: '⏭️',
    };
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
    if (!(await hasScanPermission())) throw new PermissionError();
    headFailed = true;
  }

  // A 2xx HEAD response is enough; no GET confirmation needed.
  if (!headFailed && headStatus >= 200 && headStatus < 300) {
    const result = localizeResult(classifyStatus(headStatus, headFinalUrl, url));
    return { url, status: headStatus, ...result };
  }

  // Any HEAD response other than 2xx (or a failed HEAD) must be confirmed with GET.
  if (!isOnline()) throw new OfflineError();
  if (!(await hasScanPermission())) throw new PermissionError();

  let response;
  try {
    response = await fetchWithTimeout(url, { method: 'GET' });
  } catch (getErr) {
    if (!isOnline()) throw new OfflineError();
    if (!(await hasScanPermission())) throw new PermissionError();
    return { url, status: 0, ...localizeResult(classifyFetchError(getErr)) };
  }

  const status = response.status;
  const finalUrl = response.url || url;
  await cancelResponseBody(response);
  const result = localizeResult(classifyStatus(status, finalUrl, url));
  return { url, status, ...result };
}

// -----------------------------------------------------------
// Deletion snapshots and undo
// -----------------------------------------------------------

function protectDuplicateGroups(tree, requestedIds, keepIds = [], scanResults = []) {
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

  // Never remove every copy in a duplicate group, unless the stored scan
  // results confirm that every copy in the group is dead and all were selected.
  for (const group of findDuplicates(allBookmarks)) {
    const memberIds = group.bookmarks.map((b) => String(b.id));
    if (memberIds.length < 2) continue;
    const survivors = memberIds.filter((id) => !idSet.has(id));
    if (survivors.length === 0) {
      if (allBookmarksConfirmedDead(memberIds, scanResults)) continue;
      const preferred = memberIds.find((id) => keepSet.has(id)) || memberIds[0];
      idSet.delete(preferred);
      skipped.push({ id: preferred, reason: 'duplicate_group' });
    }
  }

  return { ids: [...idSet], skipped };
}

async function deleteBookmarksWithUndoUnlocked({ ids = [], keepIds = [] } = {}) {
  await ensureInitialized();
  if (isScanRunningOrPaused()) {
    return {
      success: false,
      error: t('errorDeleteDuringScan'),
    };
  }
  let tree;
  try {
    tree = await chrome.bookmarks.getTree();
  } catch (err) {
    return { success: false, error: err.message };
  }

  const allBookmarks = flattenBookmarks(tree);
  const byId = new Map(allBookmarks.map((b) => [String(b.id), b]));
  const requested = (ids || []).map(String);
  let scanResults = [];
  try {
    const stored = await chrome.storage.local.get('scrubScanResults');
    if (Array.isArray(stored.scrubScanResults)) scanResults = stored.scrubScanResults;
  } catch {
    // Without stored results, duplicate protection stays conservative.
  }
  const scanResultsById = new Map(scanResults.map((r) => [String(r.bookmarkId), r]));
  const { ids: allowedIds, skipped } = protectDuplicateGroups(tree, requested, keepIds, scanResults);
  const errors = [];
  const targets = [];

  for (const id of allowedIds) {
    const bookmark = byId.get(id);
    if (bookmark) {
      targets.push(bookmark);
    } else {
      errors.push({ id, error: t('errorBookmarkNotFound') });
    }
  }

  if (targets.length === 0) {
    return { success: true, deleted: 0, deletedIds: [], errors, skipped };
  }

  const snapshot = {
    id: `undo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: Date.now(),
    items: targets.map((b) => {
      const item = {
        id: b.id,
        title: b.rawTitle ?? b.title,
        url: b.url,
        parentId: b.parentId,
        index: b.index,
        folderPath: b.folderPath || [],
      };
      const previousResult = scanResultsById.get(String(b.id));
      if (previousResult) item.result = previousResult;
      return item;
    }),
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
      error: t('errorSnapshotSaveFailed', [err.message]),
    };
  }

  let deleted = 0;
  const deletedIds = [];
  for (const item of snapshot.items) {
    try {
      await chrome.bookmarks.remove(item.id);
      deleted++;
      deletedIds.push(String(item.id));
    } catch (e) {
      errors.push({ id: item.id, error: e.message });
    }
  }

  if (deletedIds.length > 0) {
    try {
      const freshTree = await chrome.bookmarks.getTree();
      await updateScanDataAfterMutation({ removedIds: deletedIds, tree: freshTree });
      broadcastDataUpdated();
    } catch (err) {
      console.error('Bookmark Scrub: failed to update scan data after deletion', err);
    }
  }

  return { success: true, deleted, deletedIds, errors, skipped };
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

function restoredResultFor(item, newId) {
  if (!item.result) return null;
  return {
    ...item.result,
    bookmarkId: String(newId),
    title: item.title || item.result.title || '',
    url: item.url,
    restoredBeforeScan: true,
  };
}

async function ensureRecoveredFolder(tree) {
  const titles = recoveredFolderTitles();
  for (const title of titles) {
    const existing = findFolderByTitle(tree, title);
    if (existing) return existing.id;
  }

  const rootChildren = tree[0]?.children || [];
  const parent = rootChildren.find((node) => String(node.id) === '2' && node.children)
    || rootChildren.find((node) => node.children);
  if (!parent) {
    throw new Error(t('errorRecoverRootNotFound'));
  }
  const created = await chrome.bookmarks.create({
    parentId: parent.id,
    title: titles[0],
  });
  return created.id;
}

async function undoLastDeletionUnlocked() {
  await ensureInitialized();
  if (isScanRunningOrPaused()) {
    return {
      success: false,
      error: t('errorUndoDuringScan'),
    };
  }
  let stack;
  try {
    const stored = await chrome.storage.local.get(UNDO_STACK_KEY);
    stack = Array.isArray(stored[UNDO_STACK_KEY]) ? stored[UNDO_STACK_KEY] : [];
  } catch (err) {
    return { success: false, error: err.message };
  }

  if (stack.length === 0) {
    return { success: false, error: t('errorNoUndo') };
  }

  const entry = stack[stack.length - 1];
  const remaining = stack.slice(0, -1);
  let tree = await chrome.bookmarks.getTree();
  const existingIds = new Set(flattenBookmarks(tree).map((b) => String(b.id)));
  let recoveredFolderId = null;
  let restored = 0;
  const restoredItems = [];
  const errors = [];
  const pendingItems = [];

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
        pendingItems.push(item);
        continue;
      }
    } else {
      // If the saved index no longer fits in the existing folder, append at the end.
      try {
        const children = await chrome.bookmarks.getChildren(parentId);
        const validIndex = typeof index === 'number'
          && Number.isInteger(index)
          && index >= 0
          && index <= children.length;
        if (!validIndex) index = children.length;
      } catch {
        index = undefined;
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
      const restoredResult = restoredResultFor(item, created.id);
      if (restoredResult) {
        restoredItems.push({
          oldId: String(item.id),
          newId: String(created.id),
          result: restoredResult,
        });
      }
    } catch (err) {
      // Only fall back to the recovered folder if the original folder no longer exists.
      let folderStillExists = Boolean(parentFolder);
      try {
        const freshTree = await chrome.bookmarks.getTree();
        tree = freshTree;
        folderStillExists = Boolean(findFolderInTree(freshTree, parentId));
      } catch {
        // Keep the previous knowledge about the folder.
      }

      if (folderStillExists) {
        errors.push({ id: item.id, error: err.message });
        pendingItems.push(item);
        continue;
      }

      try {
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
        const restoredResult = restoredResultFor(item, created.id);
        if (restoredResult) {
          restoredItems.push({
            oldId: String(item.id),
            newId: String(created.id),
            result: restoredResult,
          });
        }
      } catch (fallbackErr) {
        errors.push({ id: item.id, error: fallbackErr.message });
        pendingItems.push(item);
      }
    }
  }

  const updatedStack = [...remaining];
  if (pendingItems.length > 0) {
    updatedStack.push({ ...entry, items: pendingItems });
  }

  try {
    await chrome.storage.local.set({ [UNDO_STACK_KEY]: updatedStack });
  } catch (err) {
    errors.push({ id: 'storage', error: err.message });
  }

  if (restored > 0) {
    try {
      const freshTree = await chrome.bookmarks.getTree();
      await updateScanDataAfterMutation({ restoredResults: restoredItems, tree: freshTree });
      broadcastDataUpdated();
    } catch (err) {
      console.error('Bookmark Scrub: failed to update scan data after undo', err);
    }
  }

  const failed = pendingItems.length;
  if (restored === 0 && failed > 0) {
    return {
      success: false,
      error: failed === 1
        ? t('errorRestoreNoneOne')
        : t('errorRestoreNoneOther', [String(failed)]),
      restored,
      failed,
      restoredItems,
      errors,
    };
  }

  return { success: true, restored, failed, partial: failed > 0, restoredItems, errors };
}

function deleteBookmarksWithUndo(options) {
  return enqueueOperation(() => deleteBookmarksWithUndoUnlocked(options));
}

function undoLastDeletion() {
  return enqueueOperation(() => undoLastDeletionUnlocked());
}

// -----------------------------------------------------------
// Persistent scan engine
// -----------------------------------------------------------

function snapshotScanState() {
  return {
    status: scanState.status,
    queue: scanState.queue,
    nextIndex: scanState.nextIndex,
    total: scanState.total,
    checked: scanState.checked,
    results: scanState.results,
    currentBatch: scanState.currentBatch,
    scanId: scanState.scanId,
    pausedReason: scanState.pausedReason || null,
    schemaVersion: SCAN_SCHEMA_VERSION,
    timestamp: Date.now(),
  };
}

async function saveScanState() {
  await chrome.storage.local.set({ [SCAN_STATE_KEY]: snapshotScanState() });
}

async function saveCompletedScan(duplicates) {
  await chrome.storage.local.set({
    [SCAN_STATE_KEY]: snapshotScanState(),
    scrubScanResults: scanState.results,
    scrubScanMeta: {
      schemaVersion: SCAN_SCHEMA_VERSION,
      total: scanState.total,
      checked: scanState.checked,
      completed: true,
      paused: false,
      timestamp: Date.now(),
    },
    scrubDuplicates: duplicates,
  });
}

// Keep stored results, metadata and duplicate groups in sync after a
// deletion or undo. Restored bookmarks receive new ids and inherit their
// previous scan result.
async function updateScanDataAfterMutation({ removedIds = [], restoredResults = [], tree }) {
  const removedSet = new Set(removedIds.map(String));
  let stored;
  try {
    stored = await chrome.storage.local.get([
      SCAN_STATE_KEY,
      'scrubScanResults',
      'scrubScanMeta',
    ]);
  } catch (err) {
    return { success: false, error: err.message };
  }

  const savedState = stored[SCAN_STATE_KEY];
  const hasScanData = Array.isArray(stored.scrubScanResults)
    || Array.isArray(savedState?.results)
    || Boolean(stored.scrubScanMeta)
    || scanState.status === 'completed';
  if (!hasScanData) {
    return { success: true, skipped: true };
  }

  const existingResults = Array.isArray(stored.scrubScanResults)
    ? stored.scrubScanResults
    : Array.isArray(savedState?.results)
      ? savedState.results
      : Array.isArray(scanState.results)
        ? scanState.results
        : [];

  const resultsById = new Map();
  for (const result of existingResults) {
    const id = String(result.bookmarkId);
    if (removedSet.has(id)) continue;
    resultsById.set(id, result);
  }
  for (const restored of restoredResults) {
    if (restored && restored.result) {
      resultsById.set(String(restored.newId), restored.result);
    }
  }

  const newResults = [...resultsById.values()];
  const duplicates = findDuplicates(flattenBookmarks(tree));
  const meta = {
    ...(stored.scrubScanMeta || {}),
    schemaVersion: SCAN_SCHEMA_VERSION,
    total: stored.scrubScanMeta?.total ?? scanState.total ?? newResults.length,
    checked: newResults.length,
    completed: stored.scrubScanMeta?.completed ?? (scanState.status === 'completed'),
    paused: false,
    timestamp: Date.now(),
  };

  const updates = {
    scrubScanResults: newResults,
    scrubScanMeta: meta,
    scrubDuplicates: duplicates,
  };
  if (savedState && typeof savedState === 'object') {
    updates[SCAN_STATE_KEY] = {
      ...savedState,
      schemaVersion: SCAN_SCHEMA_VERSION,
      results: newResults,
      checked: newResults.length,
      total: savedState.total ?? newResults.length,
      timestamp: Date.now(),
    };
  }

  try {
    await chrome.storage.local.set(updates);
  } catch (err) {
    return { success: false, error: err.message };
  }

  scanState.results = newResults;
  scanState.checked = newResults.length;
  scanState.duplicates = duplicates;
  return { success: true, results: newResults, duplicates };
}

async function ensureResumeAlarm() {
  try {
    await chrome.alarms.create(SCAN_ALARM_NAME, {
      delayInMinutes: RESUME_ALARM_MINUTES,
      periodInMinutes: RESUME_ALARM_MINUTES,
    });
  } catch {
    // Alarms are best-effort; a popup message can still resume the scan.
  }
}

async function clearResumeAlarm() {
  try {
    await chrome.alarms.clear(SCAN_ALARM_NAME);
  } catch {
    // Ignore alarm cleanup errors.
  }
}

async function initializeScanState() {
  let data;
  try {
    data = await chrome.storage.local.get([
      SCAN_STATE_KEY,
      'scrubScanResults',
      'scrubScanMeta',
      'scrubDuplicates',
    ]);
  } catch {
    return;
  }

  const hasAnyScanData = Boolean(
    data[SCAN_STATE_KEY]
    || data.scrubScanResults
    || data.scrubScanMeta
    || data.scrubDuplicates
  );
  if (hasAnyScanData) {
    const state = data[SCAN_STATE_KEY];
    const meta = data.scrubScanMeta;
    const stateOk = !state || state.schemaVersion === SCAN_SCHEMA_VERSION;
    const metaOk = !meta || meta.schemaVersion === SCAN_SCHEMA_VERSION;
    const resultsOk = !data.scrubScanResults || meta?.schemaVersion === SCAN_SCHEMA_VERSION;
    const duplicatesOk = !data.scrubDuplicates
      || Boolean(meta && meta.schemaVersion === SCAN_SCHEMA_VERSION)
      || Boolean(state && state.schemaVersion === SCAN_SCHEMA_VERSION);
    if (!stateOk || !metaOk || !resultsOk || !duplicatesOk) {
      // Old-format results are discarded. The undo stack is stored under a
      // separate key and is intentionally left untouched.
      scanState = emptyScanState();
      try {
        await chrome.storage.local.remove([
          SCAN_STATE_KEY,
          'scrubScanResults',
          'scrubScanMeta',
          'scrubDuplicates',
        ]);
      } catch {
        // Keep the in-memory clean state even if removal fails.
      }
      return;
    }
  }

  if (data[SCAN_STATE_KEY]) {
    const saved = data[SCAN_STATE_KEY];
    scanState.status = saved.status || 'idle';
    scanState.queue = Array.isArray(saved.queue) ? saved.queue : [];
    scanState.nextIndex = saved.nextIndex || 0;
    scanState.total = saved.total ?? scanState.queue.length;
    scanState.checked = saved.checked || 0;
    scanState.results = Array.isArray(saved.results) ? saved.results : [];
    scanState.currentBatch = saved.currentBatch || 0;
    scanState.scanId = saved.scanId || null;
    scanState.pausedReason = saved.pausedReason || null;
  } else if (Array.isArray(data.scrubScanResults)) {
    scanState.results = data.scrubScanResults;
    scanState.total = data.scrubScanMeta?.total || 0;
    scanState.checked = data.scrubScanMeta?.checked || 0;
    scanState.status = data.scrubScanMeta?.completed ? 'completed' : 'idle';
  }

  if (Array.isArray(data.scrubDuplicates)) {
    scanState.duplicates = data.scrubDuplicates;
  }

  // Never keep more than one result per bookmark id.
  const dedupedResults = dedupeResultsById(scanState.results);
  if (dedupedResults.length !== scanState.results.length) {
    scanState.results = dedupedResults;
    scanState.checked = dedupedResults.length;
    try {
      const updates = {
        [SCAN_STATE_KEY]: snapshotScanState(),
        scrubScanResults: dedupedResults,
      };
      if (data.scrubScanMeta) {
        updates.scrubScanMeta = {
          ...data.scrubScanMeta,
          schemaVersion: SCAN_SCHEMA_VERSION,
          checked: dedupedResults.length,
        };
      }
      await chrome.storage.local.set(updates);
    } catch {
      // Keep the deduplicated in-memory results even if persistence fails.
    }
  }

  // A worker that died mid-scan leaves status "running". Treat it as paused
  // so an alarm or the popup can resume it from the saved batch.
  if (scanState.status === 'running') {
    scanState.status = 'paused';
    try {
      await saveScanState();
    } catch {
      // Keep the in-memory paused state; resume will retry saving.
    }
  }

  if (scanState.status === 'paused') {
    await ensureResumeAlarm();
  }
}

function ensureInitialized() {
  if (!scanInitPromise) scanInitPromise = initializeScanState();
  return scanInitPromise;
}

async function pauseForPermission() {
  if (scanState.status !== 'running' && scanState.status !== 'paused') return false;
  scanState.status = 'paused';
  scanState.pausedReason = 'permission';
  try {
    await saveScanState();
  } catch {
    // Keep the in-memory paused state.
  }
  await clearResumeAlarm();
  broadcastProgress(false);
  return true;
}

async function pauseForOffline() {
  scanState.status = 'paused';
  scanState.pausedReason = 'offline';
  try {
    await saveScanState();
  } catch {
    // Keep the in-memory paused state.
  }
  await ensureResumeAlarm();
  broadcastProgress(false);
}

function startScanLoop() {
  if (scanRunPromise) return;
  scanRunPromise = runScanLoop().finally(() => {
    scanRunPromise = null;
  });
}

async function runScanLoop() {
  try {
    while (true) {
      if (cancelRequested || scanState.status === 'cancelled') {
        scanState.status = 'cancelled';
        try { await saveScanState(); } catch { /* ignore */ }
        broadcastProgress(false);
        return;
      }
      if (scanState.status !== 'running') return;

      if (!(await hasScanPermission())) {
        await pauseForPermission();
        return;
      }

      if (!isOnline()) {
        // Pause instead of marking links as failed while offline.
        await pauseForOffline();
        return;
      }

      // Prune bookmarks deleted from the browser since the scan started.
      const tree = await chrome.bookmarks.getTree();
      const existing = new Set(flattenBookmarks(tree).map((b) => String(b.id)));
      const processedPrefix = scanState.queue.slice(0, scanState.nextIndex);
      const remaining = scanState.queue.slice(scanState.nextIndex);
      const stillExisting = remaining.filter((bm) => existing.has(String(bm.id)));
      if (stillExisting.length !== remaining.length) {
        scanState.queue = [...processedPrefix, ...stillExisting];
        scanState.total = scanState.queue.length;
        scanState.results = scanState.results.filter((r) => existing.has(String(r.bookmarkId)));
      }

      if (scanState.nextIndex >= scanState.queue.length) break;

      const batch = scanState.queue.slice(scanState.nextIndex, scanState.nextIndex + CONFIG.BATCH_SIZE);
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
        if (err instanceof PermissionError) {
          await pauseForPermission();
          return;
        }
        if (err instanceof OfflineError) {
          await pauseForOffline();
          return;
        }
        throw err;
      }

      if (cancelRequested || scanState.status === 'cancelled') {
        scanState.status = 'cancelled';
        try { await saveScanState(); } catch { /* ignore */ }
        broadcastProgress(false);
        return;
      }
      if (scanState.status !== 'running') return;

      if (!(await hasScanPermission())) {
        // Discard the whole batch: a missing permission must never mark links dead.
        await pauseForPermission();
        return;
      }

      scanState.results = dedupeResultsById([...scanState.results, ...batchResults]);
      scanState.nextIndex += batch.length;
      scanState.checked = scanState.nextIndex;
      scanState.currentBatch += 1;

      try {
        await saveScanState();
      } catch (err) {
        console.error('Bookmark Scrub: failed to persist scan progress', err);
        scanState.status = 'paused';
        await ensureResumeAlarm();
        broadcastProgress(false);
        return;
      }

      if (cancelRequested || scanState.status === 'cancelled') {
        scanState.status = 'cancelled';
        try { await saveScanState(); } catch { /* ignore */ }
        broadcastProgress(false);
        return;
      }

      broadcastProgress(false);

      if (scanState.nextIndex < scanState.queue.length) {
        await new Promise((r) => setTimeout(r, CONFIG.DELAY_BETWEEN_BATCHES_MS));
      }
    }

    if (cancelRequested || scanState.status === 'cancelled') {
      scanState.status = 'cancelled';
      try { await saveScanState(); } catch { /* ignore */ }
      broadcastProgress(false);
      return;
    }

    // Completed: detect duplicates on the current tree and ignore deleted bookmarks.
    const tree = await chrome.bookmarks.getTree();
    const allBookmarks = flattenBookmarks(tree);
    const existing = new Set(allBookmarks.map((b) => String(b.id)));
    scanState.results = scanState.results.filter((r) => existing.has(String(r.bookmarkId)));
    scanState.checked = scanState.results.length;
    scanState.status = 'completed';
    const duplicates = findDuplicates(allBookmarks);
    scanState.duplicates = duplicates;

    try {
      await saveCompletedScan(duplicates);
    } catch (err) {
      console.error('Bookmark Scrub: failed to save completed scan', err);
    }
    await clearResumeAlarm();
    broadcastProgress(true);
  } catch (err) {
    if (err instanceof PermissionError) {
      await pauseForPermission();
      return;
    }
    console.error('Bookmark Scrub: scan loop failed', err);
    if (!cancelRequested && scanState.status !== 'cancelled') {
      scanState.status = 'paused';
      scanState.pausedReason = 'error';
      try { await saveScanState(); } catch { /* ignore */ }
      await ensureResumeAlarm();
      broadcastProgress(false);
    }
  }
}

function startScan(bookmarkIds) {
  // Serialize scan startup with deletions and undos so they never overlap.
  return enqueueOperation(() => withScanControl(async () => {
    await ensureInitialized();
    if (scanRunPromise || scanState.status === 'running' || scanState.status === 'paused') {
      return { success: false, error: t('errorAlreadyScanning') };
    }
    if (!(await hasScanPermission())) {
      return {
        success: false,
        permissionRequired: true,
        error: t('errorPermissionNeeded'),
      };
    }

    let tree;
    try {
      tree = await chrome.bookmarks.getTree();
    } catch (err) {
      return { success: false, error: err.message };
    }

    let bookmarks = flattenBookmarks(tree);
    if (bookmarkIds && bookmarkIds.length > 0) {
      const idSet = new Set(bookmarkIds.map(String));
      bookmarks = bookmarks.filter((bm) => idSet.has(String(bm.id)));
    }

    cancelRequested = false;
    scanState = {
      ...scanState,
      status: 'running',
      queue: bookmarks,
      nextIndex: 0,
      total: bookmarks.length,
      checked: 0,
      results: [],
      duplicates: [],
      currentBatch: 0,
      scanId: `scan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      pausedReason: null,
    };

    try {
      // Clear the previous scan's stored data so it can never be mixed with
      // the new scan or used as proof that a bookmark is dead.
      await chrome.storage.local.set({
        [SCAN_STATE_KEY]: snapshotScanState(),
        scrubScanResults: [],
        scrubScanMeta: {
          schemaVersion: SCAN_SCHEMA_VERSION,
          total: bookmarks.length,
          checked: 0,
          completed: false,
          paused: false,
          timestamp: Date.now(),
        },
        scrubDuplicates: [],
      });
    } catch (err) {
      scanState.status = 'idle';
      return { success: false, error: err.message };
    }

    await ensureResumeAlarm();
    // Tell every open page that the scan is active before the first batch.
    broadcastProgress(false);
    startScanLoop();
    return { success: true, total: bookmarks.length };
  }));
}

async function cancelScan() {
  return withScanControl(async () => {
    await ensureInitialized();
    if (scanState.status !== 'running' && scanState.status !== 'paused') {
      return { success: true, cancelled: false };
    }
    cancelRequested = true;
    scanState.status = 'cancelled';
    scanState.pausedReason = null;
    try {
      await saveScanState();
    } catch (err) {
      return { success: false, error: err.message };
    }
    await clearResumeAlarm();
    broadcastProgress(false);
    return { success: true, cancelled: true };
  });
}

async function resumeScan() {
  return withScanControl(async () => {
    await ensureInitialized();
    if (scanState.status !== 'paused' && scanState.status !== 'running') {
      return { success: false, error: t('errorNoScanResume') };
    }
    if (!(await hasScanPermission())) {
      scanState.status = 'paused';
      scanState.pausedReason = 'permission';
      try { await saveScanState(); } catch { /* ignore */ }
      await clearResumeAlarm();
      broadcastProgress(false);
      return { success: true, paused: true, permissionRequired: true };
    }
    if (scanRunPromise) {
      if (scanState.status !== 'paused') {
        return { success: true, alreadyRunning: true };
      }
      // A permission/offline pause can happen while the old loop is still
      // finishing its delay or request. Let it stop before starting a new one.
      await scanRunPromise.catch(() => {});
      if (scanState.status !== 'paused') {
        return { success: true, alreadyRunning: true };
      }
      if (!(await hasScanPermission())) {
        scanState.pausedReason = 'permission';
        try { await saveScanState(); } catch { /* ignore */ }
        await clearResumeAlarm();
        broadcastProgress(false);
        return { success: true, paused: true, permissionRequired: true };
      }
    }
    if (!isOnline()) {
      scanState.status = 'paused';
      scanState.pausedReason = 'offline';
      try { await saveScanState(); } catch { /* ignore */ }
      await ensureResumeAlarm();
      broadcastProgress(false);
      return { success: true, paused: true, offline: true };
    }
    cancelRequested = false;
    scanState.status = 'running';
    scanState.pausedReason = null;
    try {
      await saveScanState();
    } catch (err) {
      return { success: false, error: err.message };
    }
    await ensureResumeAlarm();
    broadcastProgress(false);
    startScanLoop();
    return { success: true, resumed: true };
  });
}

async function resumeIfNeeded() {
  await ensureInitialized();
  if (scanState.status !== 'paused' && scanState.status !== 'running') return;
  if (scanRunPromise) return;
  if (!(await hasScanPermission())) {
    scanState.status = 'paused';
    scanState.pausedReason = 'permission';
    try { await saveScanState(); } catch { /* ignore */ }
    await clearResumeAlarm();
    broadcastProgress(false);
    return;
  }
  if (!isOnline()) {
    scanState.status = 'paused';
    scanState.pausedReason = 'offline';
    try { await saveScanState(); } catch { /* ignore */ }
    await ensureResumeAlarm();
    broadcastProgress(false);
    return;
  }
  await resumeScan();
}

// Permission events are processed in order. The pending-scan flag is consumed
// before starting the scan, so a scan can never start twice.
let permissionEventChain = Promise.resolve();

function handlePermissionChange(task) {
  const run = permissionEventChain.then(task, task);
  permissionEventChain = run.then(() => undefined, () => undefined);
  return run;
}

async function onScanPermissionAdded() {
  await ensureInitialized();
  if (!(await hasScanPermission())) return;
  const pending = await takeValidPendingScanRequest();
  if (pending) {
    await startScan(pending.bookmarkIds);
    return;
  }
  if (scanState.status === 'paused' && scanState.pausedReason === 'permission') {
    await resumeScan();
  }
}

async function onScanPermissionRemoved() {
  await ensureInitialized();
  if (await hasScanPermission()) return;
  if (scanState.status === 'running' || scanState.status === 'paused') {
    await pauseForPermission();
  }
}

// -----------------------------------------------------------
// Message system (popup <-> service worker)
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
      return true; // async channel
    }

    case 'getStats': {
      // Quick summary: bookmark count, etc.
      chrome.bookmarks.getTree().then((tree) => {
        const bookmarks = flattenBookmarks(tree);
        sendResponse({ success: true, total: bookmarks.length });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;
    }

    case 'requestScanPermission': {
      (async () => {
        try {
          const pending = await handlePermissionChange(() => storePendingScanRequest(message.bookmarkIds));
          sendResponse({ success: true, expiresAt: pending.expiresAt });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'clearPendingScanRequest': {
      (async () => {
        try {
          await handlePermissionChange(async () => {
            await chrome.storage.local.remove(PENDING_SCAN_KEY);
          });
          sendResponse({ success: true });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'startScan': {
      (async () => {
        try {
          const result = await startScan(message.bookmarkIds);
          sendResponse(result);
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'getScanProgress': {
      (async () => {
        try {
          await ensureInitialized();
          sendResponse({
            running: scanState.status === 'running',
            paused: scanState.status === 'paused',
            completed: scanState.status === 'completed',
            cancelled: scanState.status === 'cancelled',
            status: scanState.status,
            total: scanState.total,
            checked: scanState.checked,
            results: scanState.results,
            pausedReason: scanState.pausedReason || null,
            permissionGranted: await hasScanPermission(),
          });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'cancelScan': {
      (async () => {
        try {
          const result = await cancelScan();
          sendResponse(result);
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'resumeScan': {
      (async () => {
        try {
          const result = await resumeScan();
          sendResponse(result);
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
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
            filename: `${t('backupFilenamePrefix')}-${stamp}.html`,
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
      (async () => {
        try {
          await ensureInitialized();
          const data = await chrome.storage.local.get('scrubDuplicates');
          sendResponse({ success: true, duplicates: data.scrubDuplicates || [] });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }
  }
});

// -----------------------------------------------------------
// Broadcast progress to the popup
// -----------------------------------------------------------

function broadcastDataUpdated() {
  chrome.runtime.sendMessage({ action: 'dataUpdated' }).catch(() => {
    // No UI page is open; that is expected.
  });
}

function broadcastProgress(completed) {
  chrome.runtime.sendMessage({
    action: completed ? 'scanComplete' : 'scanProgress',
    total: scanState.total,
    checked: scanState.checked,
    results: scanState.results,
    running: scanState.status === 'running',
    paused: scanState.status === 'paused',
    completed: !!completed || scanState.status === 'completed',
    status: scanState.status,
    pausedReason: scanState.pausedReason || null,
  }).catch(() => {
    // The popup may be closed; that is expected.
  });
}

// -----------------------------------------------------------
// Startup / alarm resume hooks
// -----------------------------------------------------------

chrome.runtime.onStartup.addListener(async () => {
  await ensureInitialized();
  await resumeIfNeeded();
});

chrome.runtime.onInstalled.addListener(async () => {
  await ensureInitialized();
  await resumeIfNeeded();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== SCAN_ALARM_NAME) return;
  await ensureInitialized();
  await resumeIfNeeded();
});

if (chrome.permissions?.onAdded) {
  chrome.permissions.onAdded.addListener((permissions) => {
    handlePermissionChange(() => onScanPermissionAdded(permissions));
  });
}

if (chrome.permissions?.onRemoved) {
  chrome.permissions.onRemoved.addListener((permissions) => {
    handlePermissionChange(() => onScanPermissionRemoved(permissions));
  });
}
