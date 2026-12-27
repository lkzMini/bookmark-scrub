// ============================================================
// Bookmark Scrub — Popup UI
// ============================================================
// Handles the whole popup/full-page UI and talks to the
// service worker via chrome.runtime.sendMessage
// ============================================================

import {
  isHttpUrl,
  formatUndoResult,
  formatDeleteResult,
  formatFolderPath,
  formatScanSummary,
  sortDuplicateGroup,
  summarizeResults,
  allBookmarksConfirmedDead,
  getDuplicateSelectionWarnings,
  resultLabel,
} from './lib/logic.js';
import { t, formatNumber, applyI18n } from './lib/i18n.js';
import { handleDialogKeydown, restoreFocus } from './lib/a11y.js';

applyI18n();

// ---- Local state ----
const state = {
  results: [],           // All scan results
  duplicates: [],        // Duplicate groups
  selectedIds: new Set(),
  scanRunning: false,
  scanPaused: false,
  scanPausedReason: null,
  scanCompleted: false,
};

let confirmTrigger = null;

const SCAN_ORIGINS = ['http://*/*', 'https://*/*'];

// ---- Type to section mapping (anything else is treated as unverified) ----
const TYPE_SECTIONS = {
  not_found: 'dead',
  gone: 'dead',
  invalid_url: 'dead',
  redirected: 'redirects',
  ok: 'ok',
  skipped: 'ok',
};

const TYPE_ORDER = ['dead', 'errors', 'redirects', 'ok'];

// ---- DOM refs ----
const $ = (s) => document.querySelector(s);

const dom = {
  btnScan: $('#btnScan'),
  btnScanEmpty: $('#btnScanEmpty'),
  btnCancel: $('#btnCancel'),
  btnExport: $('#btnExport'),
  btnUndo: $('#btnUndo'),
  statTotal: $('#statTotal'),
  statChecked: $('#statChecked'),
  statDead: $('#statDead'),
  statErrors: $('#statErrors'),
  statRedirects: $('#statRedirects'),
  statDupes: $('#statDupes'),
  progressContainer: $('#progress-container'),
  progressFill: $('#progressFill'),
  progressLabel: $('#progressLabel'),
  btnAllowContinue: $('#btnAllowContinue'),
  emptyState: $('#empty-state'),
  loadingState: $('#loading-state'),
  actionBar: $('#action-bar'),
  selectedInfo: $('#selectedInfo'),
  btnClean: $('#btnClean'),
  confirmOverlay: $('#confirmOverlay'),
  confirmText: $('#confirmText'),
  confirmOk: $('#confirmOk'),
  confirmCancel: $('#confirmCancel'),
  toast: $('#toast'),
  permissionPanel: $('#permission-panel'),
  permissionStatus: $('#permissionStatus'),
  permissionNote: $('#permission-note'),
  btnAllowScan: $('#btnAllowScan'),
  btnPermissionNotNow: $('#btnPermissionNotNow'),

  // Tabs
  badgeProblems: $('#badgeProblems'),
  badgeDuplicates: $('#badgeDuplicates'),

  // Sections
  countDead: $('#count-dead'),
  countErrors: $('#count-errors'),
  countRedirects: $('#count-redirects'),
  countOk: $('#count-ok'),
  listDead: $('#list-dead'),
  listErrors: $('#list-errors'),
  listRedirects: $('#list-redirects'),
  listOk: $('#list-ok'),

  // Duplicates
  duplicatesEmpty: $('#duplicates-empty'),
  duplicatesList: $('#duplicates-list'),
  dupesToolbar: $('#dupesToolbar'),
  selectAllDupes: $('#selectAllDupes'),
  btnCleanDupes: $('#btnCleanDupes'),

  // All
  allEmpty: $('#all-empty'),
  allList: $('#all-list'),
};

// ---- Initialization ----
document.addEventListener('DOMContentLoaded', init);

function isScanActive() {
  return state.scanRunning || state.scanPaused;
}

function hasDuplicateSelection() {
  return document.querySelectorAll('.dupe-check:checked').length > 0;
}

function updateDuplicateCleanButton() {
  if (dom.btnCleanDupes) {
    dom.btnCleanDupes.disabled = isScanActive() || !hasDuplicateSelection();
  }
}

function updateScanActionLock() {
  const locked = isScanActive();
  if (dom.btnUndo) {
    if (locked) {
      dom.btnUndo.disabled = true;
    } else {
      refreshUndoButton();
    }
  }
  if (dom.btnCleanDupes) dom.btnCleanDupes.disabled = locked || !hasDuplicateSelection();
  dom.btnClean.disabled = locked || state.selectedIds.size === 0;
  updatePausedPermissionUI();
}

function updatePausedPermissionUI() {
  if (!dom.btnAllowContinue) return;
  const show = state.scanPaused && state.scanPausedReason === 'permission' && !state.scanCompleted;
  dom.btnAllowContinue.style.display = show ? 'inline-flex' : 'none';
}

async function init() {
  bindEvents();
  await loadCachedResults();
  await refreshUndoButton();
}

// ---- Sync when regaining focus ----
// When the popup loses focus, Chrome pauses its JS.
// On focus, ask the service worker for current progress
// to avoid showing stale data.
window.addEventListener('focus', syncWithBackground);
window.addEventListener('online', () => {
  if (state.scanPaused) {
    chrome.runtime.sendMessage({ action: 'resumeScan' }).catch(() => {});
  }
});

// Also a fallback timer in case the focus event
// does not fire correctly in some versions.
let pollTimer = null;

function enterRemoteScanUI(progress) {
  state.scanRunning = Boolean(progress.running);
  state.scanPaused = Boolean(progress.paused);
  state.scanPausedReason = state.scanPaused ? (progress.pausedReason || 'offline') : null;
  state.scanCompleted = false;
  state.results = [];
  state.duplicates = [];
  state.selectedIds = new Set();
  clearLists();
  if (dom.selectAllDupes) dom.selectAllDupes.checked = false;
  document.querySelectorAll('.select-all').forEach((cb) => {
    cb.checked = false;
  });
  renderStats();
  hidePermissionPanel();
  dom.permissionNote.style.display = 'none';
  dom.emptyState.style.display = 'none';
  dom.loadingState.style.display = 'none';
  dom.btnScan.style.display = 'none';
  dom.btnCancel.style.display = 'inline-flex';
  dom.progressContainer.style.display = 'flex';
  dom.actionBar.style.display = 'flex';
  updateScanActionLock();
  startPollTimer();
}

async function syncWithBackground() {
  const progress = await chrome.runtime.sendMessage({ action: 'getScanProgress' });
  if (!progress) return;

  if (progress.cancelled && !progress.running && !progress.paused && !progress.completed) {
    if (isScanActive()) {
      stopPollTimer();
      state.scanRunning = false;
      state.scanPaused = false;
      state.scanPausedReason = null;
      state.scanCompleted = false;
      resetUI();
      updateScanActionLock();
    }
    return;
  }

  if (!progress.running && !progress.paused && !progress.completed) return;

  if (progress.running || progress.paused) {
    // The scan started, paused or resumed, possibly from another window.
    if (!isScanActive()) {
      enterRemoteScanUI(progress);
    } else {
      state.scanRunning = Boolean(progress.running);
      state.scanPaused = Boolean(progress.paused);
      state.scanPausedReason = state.scanPaused ? (progress.pausedReason || 'offline') : null;
      state.scanCompleted = false;
      updateScanActionLock();
      startPollTimer();
    }

    if (Array.isArray(progress.results)) state.results = progress.results;
    const pct = progress.total > 0
      ? Math.round((progress.checked / progress.total) * 100) : 0;
    dom.progressFill.style.width = `${pct}%`;
    dom.progressLabel.textContent = progress.paused
      ? getPausedLabel(state.scanPausedReason)
      : t('scanProgressLabel', [
        formatNumber(progress.checked),
        formatNumber(progress.total),
        formatNumber(pct),
      ]);
    dom.statChecked.textContent = formatNumber(progress.checked);
    renderStats();
    if (state.results.length > 0) {
      renderResults();
      renderAllBookmarks();
    }
    return;
  }

  if (progress.completed && !state.scanCompleted) {
    // The scan finished while we were not looking.
    state.results = progress.results || [];
    state.scanRunning = false;
    state.scanPaused = false;
    state.scanCompleted = true;

    state.scanPausedReason = null;
    dom.progressFill.style.width = '100%';
    dom.progressLabel.textContent = t('scanCompletedLabel', [formatNumber(progress.checked)]);
    dom.btnScan.textContent = t('scanAgain');
    dom.btnScan.style.display = 'inline-flex';
    dom.btnCancel.style.display = 'none';
    stopPollTimer();
    updateScanActionLock();

    const dupeResp = await chrome.runtime.sendMessage({ action: 'getDuplicates' });
    if (dupeResp.success) state.duplicates = dupeResp.duplicates || [];

    renderStats();
    renderResults();
    renderDuplicates();
    renderAllBookmarks();
  }
}

// Fallback timer while the scan runs:
// refresh every 3s in case push messages are lost.
function startPollTimer() {
  stopPollTimer();
  pollTimer = setInterval(syncWithBackground, 3000);
}

function stopPollTimer() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

// ---- Event bindings ----
function bindEvents() {
  // Scan buttons
  dom.btnScan.addEventListener('click', requestScan);
  dom.btnScanEmpty.addEventListener('click', requestScan);
  dom.btnCancel.addEventListener('click', cancelScan);
  if (dom.btnAllowScan) dom.btnAllowScan.addEventListener('click', allowAndScan);
  if (dom.btnPermissionNotNow) dom.btnPermissionNotNow.addEventListener('click', notNowPermission);
  if (dom.btnAllowContinue) dom.btnAllowContinue.addEventListener('click', allowAndContinue);

  if (dom.btnExport) dom.btnExport.addEventListener('click', exportBackup);
  if (dom.btnUndo) dom.btnUndo.addEventListener('click', undoLastDeletion);

  // Open full tab (popup only, not in full.html)
  const openTabBtn = $('#btnOpenTab');
  if (openTabBtn) {
    openTabBtn.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('full.html') });
    });
  }

  // Tab switching with arrow-key navigation
  const tabs = Array.from(document.querySelectorAll('.tab'));
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
    tab.addEventListener('keydown', (event) => {
      let nextIndex = null;
      if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
      else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = tabs.length - 1;
      if (nextIndex === null) return;
      event.preventDefault();
      const next = tabs[nextIndex];
      switchTab(next.dataset.tab);
      next.focus();
    });
  });

  // Smart select buttons
  $('#btnSelectDead').addEventListener('click', () => smartSelect('dead'));
  $('#btnSelectDupes').addEventListener('click', selectAllDupes);
  $('#btnDeselectAll').addEventListener('click', deselectAll);

  // Clean
  dom.btnClean.addEventListener('click', confirmClean);

  // Overlay
  dom.confirmCancel.addEventListener('click', () => hideOverlay());
  dom.confirmOk.addEventListener('click', executeClean);
  document.addEventListener('keydown', (event) => {
    if (dom.confirmOverlay.style.display === 'none') return;
    handleDialogKeydown(event, dom.confirmOverlay, () => hideOverlay());
  });

  // Select all duplicates top checkbox
  if (dom.selectAllDupes) {
    dom.selectAllDupes.addEventListener('change', (e) => {
      document.querySelectorAll('.dupe-check[data-kind="exact"]').forEach((cb) => {
        cb.checked = e.target.checked;
      });
      updateSelection();
    });
  }

  // Clean duplicates button
  if (dom.btnCleanDupes) {
    dom.btnCleanDupes.addEventListener('click', confirmClean);
  }

  // Delegated events for dynamic content
  document.addEventListener('change', (e) => {
    // Select-all per section
    if (e.target.classList.contains('select-all')) {
      const section = e.target.dataset.section;
      toggleSelectAll(section, e.target.checked);
    }

    // Individual bookmark checkbox
    if (e.target.classList.contains('bookmark-check')) {
      updateSelection();
    }

    // Duplicate item checkbox
    if (e.target.classList.contains('dupe-check')) {
      // Uncheck the "select all" master if any dupe is unchecked
      if (dom.selectAllDupes && !e.target.checked) {
        dom.selectAllDupes.checked = false;
      }
      updateSelection();
    }
  });
}

// ---- Load cached results ----
async function loadCachedResults() {
  dom.loadingState.style.display = 'flex';

  try {
    const resp = await chrome.runtime.sendMessage({ action: 'getStats' });
    if (resp.success) {
      dom.statTotal.textContent = formatNumber(resp.total);
    }

    const progress = await chrome.runtime.sendMessage({ action: 'getScanProgress' });

    if (progress.completed && progress.results.length > 0) {
      state.results = progress.results || [];
      state.scanCompleted = true;

      // Load duplicates
      const dupeResp = await chrome.runtime.sendMessage({ action: 'getDuplicates' });
      if (dupeResp.success) {
        state.duplicates = dupeResp.duplicates || [];
      }

      renderResults();
      renderDuplicates();
      renderAllBookmarks();

      dom.btnScan.textContent = t('scanAgain');
      dom.loadingState.style.display = 'none';
      dom.emptyState.style.display = 'none';
      dom.actionBar.style.display = 'flex';
      updateScanActionLock();
      return;
    }

    if (progress.running || progress.paused) {
      state.scanRunning = Boolean(progress.running);
      state.scanPaused = Boolean(progress.paused);
      state.scanPausedReason = state.scanPaused ? (progress.pausedReason || 'offline') : null;
      state.results = progress.results || [];

      dom.btnScan.style.display = 'none';
      dom.btnCancel.style.display = 'inline-flex';
      dom.progressContainer.style.display = 'flex';
      dom.emptyState.style.display = 'none';
      dom.loadingState.style.display = 'none';
      dom.actionBar.style.display = 'flex';

      const pct = progress.total > 0
        ? Math.round((progress.checked / progress.total) * 100) : 0;
      dom.progressFill.style.width = `${pct}%`;
      dom.progressLabel.textContent = state.scanPaused
        ? getPausedLabel(state.scanPausedReason)
        : t('scanProgressLabel', [
          formatNumber(progress.checked),
          formatNumber(progress.total),
          formatNumber(pct),
        ]);
      dom.statChecked.textContent = formatNumber(progress.checked);

      // Show partial results if any
      if (state.results.length > 0) {
        renderStats();
        renderResults();
        renderAllBookmarks();
      }

      updateScanActionLock();
      startPollTimer();
      return;
    }

    // No previous data - show empty state
    dom.loadingState.style.display = 'none';
    dom.emptyState.style.display = 'flex';
    dom.actionBar.style.display = 'none';
    updateScanActionLock();

  } catch (err) {
    console.error(t('errorLoadingData', [err?.message || String(err)]), err);
    dom.loadingState.style.display = 'none';
    dom.emptyState.style.display = 'flex';
    dom.actionBar.style.display = 'none';
  }
}

// ---- Scanning ----
// Site permission helpers live here too.
function getPausedLabel(reason) {
  if (reason === 'permission') return t('pausedPermission');
  if (reason === 'error') return t('pausedError');
  return t('pausedOffline');
}

async function hasScanPermission() {
  try {
    return Boolean(await chrome.permissions.contains({ origins: SCAN_ORIGINS }));
  } catch {
    return false;
  }
}

function showPermissionPanel() {
  dom.emptyState.style.display = 'none';
  dom.loadingState.style.display = 'none';
  dom.permissionNote.style.display = 'none';
  dom.permissionStatus.style.display = 'none';
  dom.permissionStatus.replaceChildren();
  dom.permissionPanel.style.display = 'flex';
  if (dom.btnAllowScan) dom.btnAllowScan.focus();
}

function hidePermissionPanel() {
  dom.permissionPanel.style.display = 'none';
}

function restoreEmptyStateIfNeeded() {
  if (!state.scanCompleted && !isScanActive() && state.results.length === 0) {
    dom.emptyState.style.display = 'flex';
  }
}

function showPermissionNote() {
  dom.permissionNote.textContent = t('permissionNote');
  dom.permissionNote.style.display = 'block';
  restoreEmptyStateIfNeeded();
}

async function requestScan() {
  const granted = await hasScanPermission();
  if (!granted) {
    showPermissionPanel();
    return;
  }
  hidePermissionPanel();
  dom.permissionNote.style.display = 'none';
  await startScan();
}

function clearPendingScanRequest() {
  try {
    const response = chrome.runtime.sendMessage({ action: 'clearPendingScanRequest' });
    if (response && typeof response.catch === 'function') {
      response.catch(() => {});
    }
  } catch {
    // Nothing else to clear if the background is unreachable.
  }
}

function allowAndScan() {
  // chrome.permissions.request MUST run directly inside this click handler,
  // before any asynchronous step, or Chrome rejects it as missing a user gesture.
  try {
    const pendingMessage = chrome.runtime.sendMessage({ action: 'requestScanPermission' });
    if (pendingMessage && typeof pendingMessage.catch === 'function') {
      pendingMessage.catch(() => {});
    }
  } catch {
    // The background may still start from the permission event.
  }
  dom.permissionStatus.style.display = 'none';
  let request;
  try {
    request = chrome.permissions.request({ origins: SCAN_ORIGINS });
  } catch {
    clearPendingScanRequest();
    hidePermissionPanel();
    showPermissionNote();
    return;
  }
  Promise.resolve(request).then((granted) => {
    if (granted) {
      hidePermissionPanel();
      dom.permissionNote.style.display = 'none';
      prepareScanUI();
      startPollTimer();
      syncWithBackground();
    } else {
      clearPendingScanRequest();
      hidePermissionPanel();
      showPermissionNote();
      if (dom.btnScan) dom.btnScan.focus();
    }
  }).catch(() => {
    clearPendingScanRequest();
    hidePermissionPanel();
    showPermissionNote();
    if (dom.btnScan) dom.btnScan.focus();
  });
}

function allowAndContinue() {
  // chrome.permissions.request MUST run directly inside this click handler,
  // before any asynchronous step, or Chrome rejects it as missing a user gesture.
  let request;
  try {
    request = chrome.permissions.request({ origins: SCAN_ORIGINS });
  } catch {
    clearPendingScanRequest();
    updatePausedPermissionUI();
    if (dom.btnAllowContinue) dom.btnAllowContinue.focus();
    return;
  }
  Promise.resolve(request).then((granted) => {
    if (!granted) {
      // Stay paused and keep the button visible so the user can try again.
      clearPendingScanRequest();
      updatePausedPermissionUI();
      if (dom.btnAllowContinue) dom.btnAllowContinue.focus();
      return;
    }
    // Resume the same scan from its saved position; the background also
    // resumes on permission.onAdded.
    startPollTimer();
    chrome.runtime.sendMessage({ action: 'resumeScan' })
      .then(() => syncWithBackground())
      .catch(() => syncWithBackground());
  }).catch(() => {
    clearPendingScanRequest();
    updatePausedPermissionUI();
    if (dom.btnAllowContinue) dom.btnAllowContinue.focus();
  });
}

function notNowPermission() {
  hidePermissionPanel();
  showPermissionNote();
  if (dom.btnScan) dom.btnScan.focus();
}

function prepareScanUI() {
  hidePermissionPanel();
  dom.permissionNote.style.display = 'none';
  dom.emptyState.style.display = 'none';
  dom.loadingState.style.display = 'none';
  dom.btnScan.style.display = 'none';
  dom.btnCancel.style.display = 'inline-flex';
  dom.progressContainer.style.display = 'flex';
  dom.actionBar.style.display = 'flex';

  state.results = [];
  state.duplicates = [];
  state.selectedIds = new Set();
  state.scanRunning = true;
  state.scanPaused = false;
  state.scanPausedReason = null;
  state.scanCompleted = false;

  dom.progressFill.style.width = '0%';
  dom.progressLabel.textContent = t('startingScan');
  updateScanActionLock();

  // Clear lists
  clearLists();
  if (dom.selectAllDupes) dom.selectAllDupes.checked = false;
  document.querySelectorAll('.select-all').forEach((cb) => {
    cb.checked = false;
  });
  dom.btnCancel.focus();
}

async function startScan() {
  prepareScanUI();

  const resp = await chrome.runtime.sendMessage({ action: 'startScan' });

  if (!resp.success) {
    state.scanRunning = false;
    state.scanPaused = false;
    state.scanPausedReason = null;
    resetUI();
    if (resp.permissionRequired) {
      showPermissionPanel();
      return;
    }
    showToast(resp.error || t('errorStartingScan'), 'error');
    if (dom.btnScan) dom.btnScan.focus();
    return;
  }

  dom.statTotal.textContent = formatNumber(resp.total);

  startPollTimer();
}

async function cancelScan() {
  await chrome.runtime.sendMessage({ action: 'cancelScan' });
  state.scanRunning = false;
  state.scanPaused = false;
  state.scanPausedReason = null;
  stopPollTimer();
  showToast(t('scanCanceled'), '');
  resetUI();
  updateScanActionLock();
  if (dom.btnScan) dom.btnScan.focus();
}

// ---- Progress messages (from service worker) ----
chrome.runtime.onMessage.addListener((msg) => {
  switch (msg.action) {
    case 'scanProgress':
      handleProgress(msg);
      break;
    case 'scanComplete':
      handleComplete(msg);
      break;
    case 'dataUpdated':
      refreshFromBackground();
      break;
  }
});

// Reload stats, results and duplicate groups from the service worker so
// every open page (popup and full tab) shows the same stored data.
async function refreshFromBackground() {
  try {
    const [stats, progress] = await Promise.all([
      chrome.runtime.sendMessage({ action: 'getStats' }),
      chrome.runtime.sendMessage({ action: 'getScanProgress' }),
    ]);
    if (stats && stats.success) {
      dom.statTotal.textContent = formatNumber(stats.total);
    }
    if (progress && Array.isArray(progress.results)) {
      state.results = progress.results;
    }
    if (progress && progress.completed) {
      state.scanCompleted = true;
    }
    const dupeResp = await chrome.runtime.sendMessage({ action: 'getDuplicates' });
    if (dupeResp && dupeResp.success) {
      state.duplicates = dupeResp.duplicates || [];
    }
  } catch (err) {
    console.error(t('errorUpdatingData', [err?.message || String(err)]), err);
  }

  state.selectedIds = new Set();
  if (dom.selectAllDupes) dom.selectAllDupes.checked = false;
  document.querySelectorAll('.select-all').forEach((cb) => {
    cb.checked = false;
  });

  renderStats();
  renderResults();
  renderDuplicates();
  renderAllBookmarks();
  updateSelection();
  await refreshUndoButton();

  if (summarizeResults(state.results).review === 0) {
    dom.actionBar.style.display = 'none';
  } else {
    dom.actionBar.style.display = 'flex';
  }
}

function handleProgress(msg) {
  const wasActive = isScanActive();
  const active = Boolean(msg.running || msg.paused);

  if (!active) {
    state.scanRunning = false;
    state.scanPaused = false;
    state.scanPausedReason = null;
    if (wasActive) {
      stopPollTimer();
      if (msg.status === 'cancelled') {
        state.scanCompleted = false;
        resetUI();
      }
      updateScanActionLock();
    }
    return;
  }

  if (!wasActive) {
    enterRemoteScanUI(msg);
  } else {
    state.scanRunning = Boolean(msg.running);
    state.scanPaused = Boolean(msg.paused);
    state.scanPausedReason = state.scanPaused ? (msg.pausedReason || 'offline') : null;
    updateScanActionLock();
    startPollTimer();
  }
  state.scanCompleted = false;

  const pct = msg.total > 0 ? Math.round((msg.checked / msg.total) * 100) : 0;
  dom.progressFill.style.width = `${pct}%`;
  if (state.scanPaused) {
    dom.progressLabel.textContent = getPausedLabel(state.scanPausedReason);
  } else {
    dom.progressLabel.textContent = t('scanProgressLabel', [
      formatNumber(msg.checked),
      formatNumber(msg.total),
      formatNumber(pct),
    ]);
  }
  dom.statChecked.textContent = formatNumber(msg.checked);

  if (Array.isArray(msg.results) && msg.results.length >= state.results.length) {
    state.results = msg.results;
    renderStats();
    if (!wasActive) {
      renderResults();
      renderAllBookmarks();
    }
  }
}

async function handleComplete(msg) {
  state.scanRunning = false;
  state.scanPaused = false;
  state.scanPausedReason = null;
  state.scanCompleted = true;
  state.results = msg.results || [];

  dom.progressFill.style.width = '100%';
  dom.progressLabel.textContent = t('scanCompletedLabel', [formatNumber(msg.checked)]);

  dom.btnScan.textContent = t('scanAgain');
  dom.btnScan.style.display = 'inline-flex';
  dom.btnCancel.style.display = 'none';
  updateScanActionLock();

  stopPollTimer();

  // Load duplicates
  const dupeResp = await chrome.runtime.sendMessage({ action: 'getDuplicates' });
  if (dupeResp.success) {
    state.duplicates = dupeResp.duplicates || [];
  }

  renderStats();
  renderResults();
  renderDuplicates();
  renderAllBookmarks();

  const { review, dead } = summarizeResults(state.results);

  if (review > 0) {
    showToast(formatScanSummary(review, dead), 'success');
  } else {
    showToast(t('scanCompleteOk'), 'success');
  }
}

// ---- Render: Stats ----
function renderStats() {
  const byType = groupByType(state.results);
  const summary = summarizeResults(state.results);
  dom.statChecked.textContent = formatNumber(state.results.length);
  dom.statDead.textContent = formatNumber(summary.dead);
  dom.statErrors.textContent = formatNumber((byType.errors || []).length);
  dom.statRedirects.textContent = formatNumber((byType.redirects || []).length);
  dom.statDupes.textContent = formatNumber(state.duplicates.length);

  dom.badgeProblems.textContent = formatNumber(summary.review);
  dom.badgeDuplicates.textContent = formatNumber(state.duplicates.length);
}

// ---- Render: Results by category ----
function renderResults() {
  const byType = groupByType(state.results);

  for (const type of TYPE_ORDER) {
    const items = byType[type] || [];
    const countEl = dom[`count${type.charAt(0).toUpperCase() + type.slice(1)}`];
    if (countEl) countEl.textContent = formatNumber(items.length);

    const listEl = dom[`list${type.charAt(0).toUpperCase() + type.slice(1)}`];
    if (!listEl) continue;

    listEl.replaceChildren();
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'bookmark-item';
      empty.style.color = 'var(--text-muted)';
      empty.style.fontSize = '12px';
      empty.style.padding = '8px 16px';
      empty.textContent = t('none');
      listEl.appendChild(empty);
      continue;
    }

    for (const item of items) {
      const el = createBookmarkItem(item);
      listEl.appendChild(el);
    }
  }

  // Update stat counts again
  renderStats();
}

function groupByType(results) {
  const groups = {};
  for (const r of results) {
    const section = TYPE_SECTIONS[r.type] || 'errors';
    if (!groups[section]) groups[section] = [];
    groups[section].push(r);
  }
  return groups;
}

// ---- Bookmark item DOM ----
function createBookmarkItem(item) {
  const div = document.createElement('div');
  div.className = 'bookmark-item';

  // Checkbox
  const displayTitle = item.title || t('untitled');
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.className = 'bookmark-check';
  cb.value = item.bookmarkId;
  cb.setAttribute('aria-label', t('selectBookmarkAria', [displayTitle]));
  if (state.selectedIds.has(item.bookmarkId)) cb.checked = true;
  cb.addEventListener('change', () => updateSelection());
  div.appendChild(cb);

  // Info
  const info = document.createElement('div');
  info.className = 'bookmark-info';

  const title = document.createElement('div');
  title.className = 'bookmark-title';
  title.textContent = displayTitle;
  info.appendChild(title);

  if (item.path && item.path.length > 0) {
    const path = document.createElement('div');
    path.className = 'bookmark-path';
    path.textContent = item.path.join(' › ');
    info.appendChild(path);
  }

  const url = document.createElement(isHttpUrl(item.url) ? 'a' : 'div');
  url.className = 'bookmark-url';
  url.textContent = item.url;
  if (url.tagName === 'A') {
    url.href = item.url;
    url.target = '_blank';
    url.rel = 'noopener noreferrer';
  }
  info.appendChild(url);

  if (item.newUrl) {
    const newUrl = document.createElement('div');
    newUrl.className = 'redirect-new-url';
    newUrl.textContent = `→ ${item.newUrl}`;
    info.appendChild(newUrl);
  }

  div.appendChild(info);

  // Status badge
  const badge = document.createElement('span');
  badge.className = `bookmark-status status-${getStatusClass(item)}`;
  badge.textContent = `${item.icon || ''} ${resultLabel(item, t)}`;
  div.appendChild(badge);

  return div;
}

function getStatusClass(item) {
  const section = TYPE_SECTIONS[item.type] || '';
  if (section === 'dead') return 'dead';
  if (section === 'errors') return 'error';
  if (section === 'redirects') return 'redirect';
  if (section === 'ok') return 'ok';
  return 'default';
}

// ---- Render: Duplicates ----
function renderDuplicates() {
  dom.duplicatesList.replaceChildren();

  if (!state.duplicates || state.duplicates.length === 0) {
    dom.duplicatesEmpty.style.display = 'flex';
    if (dom.dupesToolbar) dom.dupesToolbar.style.display = 'none';
    updateDuplicateCleanButton();
    return;
  }

  dom.duplicatesEmpty.style.display = 'none';
  if (dom.dupesToolbar) dom.dupesToolbar.style.display = 'flex';

  for (const group of state.duplicates) {
    const groupEl = document.createElement('div');
    groupEl.className = 'duplicate-group';

    const allDead = allBookmarksConfirmedDead(
      (group.bookmarks || []).map((bm) => bm.id),
      state.results
    );

    // Sort by dateAdded (oldest first = keep)
    const sorted = sortDuplicateGroup(group);
    const kept = sorted[0];

    // Header
    const header = document.createElement('div');
    header.className = 'duplicate-header';
    const countEl = document.createElement('span');
    countEl.className = 'dup-count';
    const kindLabel = group.kind === 'possible' ? t('duplicatePossible') : t('duplicateExact');
    countEl.textContent = `${t('duplicateCopies', [formatNumber(group.count)])} · ${kindLabel}${allDead ? t('duplicateAllDeadSuffix') : ''}`;
    header.appendChild(countEl);
    const urlEl = document.createElement('span');
    urlEl.className = 'dup-url';
    urlEl.textContent = kept?.url || group.normalizedUrl;
    header.appendChild(urlEl);
    groupEl.appendChild(header);

    // Items
    const items = document.createElement('div');
    items.className = 'duplicate-items';

    sorted.forEach((bm, idx) => {
      const item = document.createElement('div');
      item.className = 'duplicate-item';

      if (idx === 0 && !allDead) {
        // Keep this one unless the scan confirmed every copy is dead.
        const badge = document.createElement('span');
        badge.className = 'keep-badge';
        badge.textContent = t('duplicateKeepBadge');
        item.appendChild(badge);
      } else {
        // Mark for deletion (never preselected)
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'dupe-check';
        cb.dataset.keepId = allDead ? '' : sorted[0].id;
        cb.dataset.removeId = bm.id;
        cb.dataset.kind = group.kind || 'exact';
        cb.checked = false;
        cb.setAttribute('aria-label', t('selectDuplicateAria', [bm.title || t('untitled')]));
        item.appendChild(cb);
      }

      const title = document.createElement('span');
      title.className = 'dup-title';
      title.textContent = bm.title || t('untitled');
      item.appendChild(title);

      const folder = document.createElement('span');
      folder.className = 'dup-folder';
      folder.textContent = formatFolderPath(bm, t);
      item.appendChild(folder);

      items.appendChild(item);
    });

    groupEl.appendChild(items);
    dom.duplicatesList.appendChild(groupEl);
  }

  updateDuplicateCleanButton();
}

// ---- Render: All bookmarks sorted by severity ----
function renderAllBookmarks() {
  dom.allList.replaceChildren();

  if (!state.results || state.results.length === 0) {
    dom.allEmpty.style.display = 'flex';
    return;
  }

  dom.allEmpty.style.display = 'none';

  // Sort: severity descending (worst first), then alphabetically
  const sorted = [...state.results].sort((a, b) => {
    if (b.severity !== a.severity) return b.severity - a.severity;
    return (a.title || '').localeCompare(b.title || '');
  });

  for (const item of sorted) {
    const el = createBookmarkItem(item);
    dom.allList.appendChild(el);
  }
}

// ---- Selection ----
function updateSelection() {
  state.selectedIds = new Set();

  document.querySelectorAll('.bookmark-check:checked').forEach((cb) => {
    state.selectedIds.add(cb.value);
  });

  document.querySelectorAll('.dupe-check:checked').forEach((cb) => {
    state.selectedIds.add(cb.dataset.removeId);
  });

  const selectedCount = state.selectedIds.size;
  if (selectedCount === 0) {
    dom.selectedInfo.textContent = t('selectedZero');
  } else if (selectedCount === 1) {
    dom.selectedInfo.textContent = t('selectedOne');
  } else {
    dom.selectedInfo.textContent = t('selectedOther', [formatNumber(selectedCount)]);
  }
  const locked = isScanActive();
  dom.btnClean.disabled = locked || state.selectedIds.size === 0;
  if (dom.btnCleanDupes) dom.btnCleanDupes.disabled = locked || !hasDuplicateSelection();
}

function toggleSelectAll(section, checked) {
  const listEl = dom[`list${section.charAt(0).toUpperCase() + section.slice(1)}`];
  if (!listEl) return;
  listEl.querySelectorAll('.bookmark-check').forEach((cb) => {
    cb.checked = checked;
  });
  updateSelection();
}

function smartSelect(section) {
  const listEl = dom[`list${section.charAt(0).toUpperCase() + section.slice(1)}`];
  if (!listEl) return;
  listEl.querySelectorAll('.bookmark-check').forEach((cb) => {
    cb.checked = true;
  });
  updateSelection();
}

function deselectAll() {
  document.querySelectorAll('.bookmark-check, .dupe-check').forEach((cb) => {
    cb.checked = false;
  });
  if (dom.selectAllDupes) dom.selectAllDupes.checked = false;
  updateSelection();
}

function selectAllDupes() {
  document.querySelectorAll('.dupe-check[data-kind="exact"]').forEach((cb) => {
    cb.checked = true;
  });
  if (dom.selectAllDupes) dom.selectAllDupes.checked = true;
  updateSelection();
}

// ---- Confirmation and cleanup ----
function confirmClean() {
  const count = state.selectedIds.size;
  if (count === 0) return;

  const duplicateInfo = getDuplicateSelectionWarnings(
    state.duplicates,
    state.selectedIds,
    state.results
  );
  let extra = '';
  if (duplicateInfo.protectedGroups > 0) {
    extra += duplicateInfo.protectedGroups === 1
      ? t('confirmProtectedOne')
      : t('confirmProtectedOther', [formatNumber(duplicateInfo.protectedGroups)]);
  }
  if (duplicateInfo.allDeadGroups > 0) {
    extra += duplicateInfo.allDeadGroups === 1
      ? t('confirmAllDeadOne')
      : t('confirmAllDeadOther', [formatNumber(duplicateInfo.allDeadGroups)]);
  }

  dom.confirmText.textContent = count === 1
    ? t('confirmDeleteOne', [extra])
    : t('confirmDeleteOther', [formatNumber(count), extra]);
  openConfirmDialog();
}

function openConfirmDialog() {
  confirmTrigger = document.activeElement;
  dom.confirmOverlay.style.display = 'flex';
  dom.confirmCancel.focus();
}

function hideOverlay({ restore = true } = {}) {
  const wasOpen = dom.confirmOverlay.style.display !== 'none';
  dom.confirmOverlay.style.display = 'none';
  if (!wasOpen) return;
  if (restore) {
    if (!restoreFocus(confirmTrigger) && dom.btnScan && dom.btnScan.style.display !== 'none') {
      dom.btnScan.focus();
    }
  }
  confirmTrigger = null;
}

function focusAfterCleanup() {
  for (const element of [dom.btnUndo, dom.btnScan, dom.btnScanEmpty, dom.btnClean]) {
    if (!element || element.disabled || element.style.display === 'none') continue;
    if (restoreFocus(element)) return;
  }
}

async function executeClean() {
  hideOverlay({ restore: false });

  const ids = Array.from(state.selectedIds);
  if (ids.length === 0) return;

  dom.btnClean.disabled = true;
  dom.btnClean.textContent = t('deleting');

  try {
    const resp = await chrome.runtime.sendMessage({
      action: 'deleteBookmarks',
      ids: ids,
    });

    if (resp.success) {
      const outcome = formatDeleteResult(resp);
      showToast(outcome.message, outcome.type);

      if (resp.errors && resp.errors.length > 0) {
        console.warn(t('warnDeleteErrors'), resp.errors);
      }

      // Reload stored results, duplicates and counters from the background.
      await refreshFromBackground();
    } else {
      showToast(t('deleteErrorPrefix', [resp.error]), 'error');
    }
  } catch (err) {
    showToast(t('errorDeleting', [err.message]), 'error');
  }

  dom.btnClean.disabled = false;
  dom.btnClean.textContent = t('cleanSelected');
  updateScanActionLock();
  focusAfterCleanup();
}

// ---- Backup and undo ----
async function exportBackup() {
  if (!dom.btnExport) return;
  dom.btnExport.disabled = true;
  try {
    const resp = await chrome.runtime.sendMessage({ action: 'exportBackup' });
    if (!resp || !resp.success) {
      showToast(t('errorExporting', [resp?.error || t('invalidResponse')]), 'error');
      return;
    }
    const blob = new Blob([resp.html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = resp.filename || 'bookmark-scrub-backup.html';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    showToast(t('exportSuccess'), 'success');
  } catch (err) {
    showToast(t('errorExporting', [err.message]), 'error');
  } finally {
    dom.btnExport.disabled = false;
  }
}

async function refreshUndoButton() {
  if (!dom.btnUndo) return;
  if (isScanActive()) {
    dom.btnUndo.disabled = true;
    return;
  }
  try {
    const resp = await chrome.runtime.sendMessage({ action: 'getUndoStatus' });
    if (resp && resp.success) {
      dom.btnUndo.disabled = !resp.canUndo;
    }
  } catch {
    // Ignore status errors; the button remains as-is.
  }
}

async function undoLastDeletion() {
  if (!dom.btnUndo) return;
  dom.btnUndo.disabled = true;
  try {
    const resp = await chrome.runtime.sendMessage({ action: 'undoLastDeletion' });
    const outcome = formatUndoResult(resp);
    showToast(outcome.message, outcome.type);
    if (resp && resp.errors && resp.errors.length > 0) {
      console.warn(t('warnUndoErrors'), resp.errors);
    }
    if (resp && resp.success) {
      await refreshFromBackground();
    }
  } catch (err) {
    showToast(t('errorUndoing', [err.message]), 'error');
  } finally {
    await refreshUndoButton();
  }
}

// ---- Tabs ----
function switchTab(tab) {
  document.querySelectorAll('.tab').forEach((button) => {
    const active = button.dataset.tab === tab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
    button.tabIndex = active ? 0 : -1;
  });
  document.querySelectorAll('.tab-content').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tabContent-${tab}`);
  });
}

// ---- Helpers ----
function clearLists() {
  for (const type of TYPE_ORDER) {
    const listEl = dom[`list${type.charAt(0).toUpperCase() + type.slice(1)}`];
    if (listEl) listEl.replaceChildren();
  }
  dom.duplicatesList.replaceChildren();
  dom.allList.replaceChildren();
}

function resetUI() {
  dom.btnScan.style.display = 'inline-flex';
  dom.btnCancel.style.display = 'none';
  dom.progressContainer.style.display = 'none';
  dom.btnScan.textContent = state.scanCompleted ? t('scanAgain') : t('scanAll');
  updateScanActionLock();
}

function showToast(msg, type = '') {
  dom.toast.textContent = msg;
  dom.toast.className = `toast ${type}`;
  dom.toast.style.display = 'block';

  clearTimeout(dom.toast._timer);
  dom.toast._timer = setTimeout(() => {
    dom.toast.style.display = 'none';
  }, 4000);
}
