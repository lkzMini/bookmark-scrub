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
  allBookmarksConfirmedDead,
  getDuplicateSelectionWarnings,
} from './lib/logic.js';

// ---- Local state ----
const state = {
  totalBookmarks: 0,
  results: [],           // All scan results
  duplicates: [],        // Duplicate groups
  selectedIds: new Set(),
  scanRunning: false,
  scanPaused: false,
  scanPausedReason: null,
  scanCompleted: false,
  currentTab: 'problems',
};

const SCAN_ORIGINS = ['http://*/*', 'https://*/*'];
const PERMISSION_NOTE = 'Sin acceso a los sitios web no se puede escanear. Puedes permitirlo más tarde volviendo a pulsar «Escanear todo» y eligiendo «Permitir y escanear», o en chrome://extensions → Bookmark Scrub → Detalles → Acceso a sitios.';

// ---- Type to section mapping ----
const TYPE_SECTIONS = {
  not_found: 'dead',
  gone: 'dead',
  invalid_url: 'dead',
  unverified: 'errors',
  timeout: 'errors',
  server_error: 'errors',
  ssl_error: 'errors',
  connection_reset: 'errors',
  network_error: 'errors',
  unknown_error: 'errors',
  dns_failure: 'errors',
  connection_refused: 'errors',
  auth_required: 'errors',
  forbidden: 'errors',
  rate_limited: 'errors',
  redirected: 'redirects',
  ok: 'ok',
  skipped: 'ok',
  unknown: 'errors',
  no_internet: 'errors',
};

const TYPE_ORDER = ['dead', 'errors', 'redirects', 'auth', 'ok'];
const TYPE_LABELS = {
  dead: 'Caídos',
  errors: 'Errores de servidor',
  redirects: 'Redirecciones',
  auth: 'Acceso restringido',
  ok: 'Funcionan',
};
const TYPE_ICONS = {
  dead: '💀',
  errors: '⚠️',
  redirects: '🔀',
  auth: '🔒',
  ok: '✅',
};

// ---- DOM refs ----
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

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
  emptyState: $('#empty-state'),
  loadingState: $('#loading-state'),
  actionBar: $('#action-bar'),
  selectedCount: $('#selectedCount'),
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
  tabProblems: $('#tabProblems'),
  tabDuplicates: $('#tabDuplicates'),
  tabAll: $('#tabAll'),
  badgeProblems: $('#badgeProblems'),
  badgeDuplicates: $('#badgeDuplicates'),

  // Sections
  countDead: $('#count-dead'),
  countErrors: $('#count-errors'),
  countRedirects: $('#count-redirects'),
  countAuth: $('#count-auth'),
  countOk: $('#count-ok'),
  listDead: $('#list-dead'),
  listErrors: $('#list-errors'),
  listRedirects: $('#list-redirects'),
  listAuth: $('#list-auth'),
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

function updateScanActionLock() {
  const locked = isScanActive();
  if (dom.btnUndo) {
    if (locked) {
      dom.btnUndo.disabled = true;
    } else {
      refreshUndoButton();
    }
  }
  if (dom.btnCleanDupes) dom.btnCleanDupes.disabled = locked;
  dom.btnClean.disabled = locked || state.selectedIds.size === 0;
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

async function syncWithBackground() {
  const progress = await chrome.runtime.sendMessage({ action: 'getScanProgress' });
  if (!progress || !progress.running && !progress.paused && !progress.completed) return;

  if ((progress.running || progress.paused) && !state.scanRunning) {
    // The scan started or paused while we were not looking.
    state.scanRunning = true;
    state.scanPaused = !!progress.paused;
    state.scanCompleted = false;
    dom.btnScan.style.display = 'none';
    dom.btnCancel.style.display = 'inline-flex';
    dom.progressContainer.style.display = 'flex';
    dom.emptyState.style.display = 'none';
    dom.loadingState.style.display = 'none';
    dom.actionBar.style.display = 'flex';
    updateScanActionLock();
    startPollTimer();
  }

  if (progress.completed && !state.scanCompleted) {
    // The scan finished while we were not looking.
    state.results = progress.results || [];
    state.scanRunning = false;
    state.scanPaused = false;
    state.scanCompleted = true;

    state.scanPausedReason = null;
    dom.progressFill.style.width = '100%';
    dom.progressLabel.textContent = `Completado: ${progress.checked.toLocaleString()} verificados`;
    dom.btnScan.textContent = 'Volver a escanear';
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
    return;
  }

  if (progress.paused) {
    state.scanPaused = true;
    state.scanPausedReason = progress.pausedReason || 'offline';
    dom.progressLabel.textContent = getPausedLabel(state.scanPausedReason);
    if (progress.results && progress.results.length > state.results.length) {
      state.results = progress.results;
      renderStats();
    }
    return;
  }

  if (progress.running) {
    state.scanPaused = false;
    state.scanPausedReason = null;
    const pct = progress.total > 0 ? Math.round((progress.checked / progress.total) * 100) : 0;
    dom.progressFill.style.width = `${pct}%`;
    dom.progressLabel.textContent = `${progress.checked.toLocaleString()} / ${progress.total.toLocaleString()} (${pct}%)`;
    dom.statChecked.textContent = progress.checked.toLocaleString();
    if (progress.results && progress.results.length > state.results.length) {
      state.results = progress.results;
      renderStats();
    }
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

  if (dom.btnExport) dom.btnExport.addEventListener('click', exportBackup);
  if (dom.btnUndo) dom.btnUndo.addEventListener('click', undoLastDeletion);

  // Open full tab (popup only, not in full.html)
  const openTabBtn = $('#btnOpenTab');
  if (openTabBtn) {
    openTabBtn.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('full.html') });
    });
  }

  // Tab switching
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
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
      state.totalBookmarks = resp.total;
      dom.statTotal.textContent = resp.total.toLocaleString();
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

      dom.btnScan.textContent = 'Volver a escanear';
      dom.loadingState.style.display = 'none';
      dom.emptyState.style.display = 'none';
      dom.actionBar.style.display = 'flex';
      updateScanActionLock();
      return;
    }

    if (progress.running || progress.paused) {
      state.scanRunning = true;
      state.scanPaused = !!progress.paused;
      state.results = progress.results || [];

      dom.btnScan.style.display = 'none';
      dom.btnCancel.style.display = 'inline-flex';
      dom.progressContainer.style.display = 'flex';
      dom.emptyState.style.display = 'none';
      dom.loadingState.style.display = 'none';
      dom.actionBar.style.display = 'flex';

      if (progress.paused) {
        state.scanPausedReason = progress.pausedReason || 'offline';
        dom.progressLabel.textContent = getPausedLabel(state.scanPausedReason);
      }

      // Show partial results if any
      if (state.results.length > 0) {
        const pct = progress.total > 0
          ? Math.round((progress.checked / progress.total) * 100) : 0;
        dom.progressFill.style.width = `${pct}%`;
        if (!progress.paused) {
          dom.progressLabel.textContent =
            `${progress.checked.toLocaleString()} / ${progress.total.toLocaleString()} (${pct}%)`;
        }
        dom.statChecked.textContent = progress.checked.toLocaleString();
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
    console.error('Error al cargar datos:', err);
    dom.loadingState.style.display = 'none';
    dom.emptyState.style.display = 'flex';
    dom.actionBar.style.display = 'none';
  }
}

// ---- Scanning and site permission ----
function getPausedLabel(reason) {
  if (reason === 'permission') {
    return 'Escaneo pausado: se retiró el permiso de acceso a los sitios web. Los resultados se conservaron.';
  }
  if (reason === 'error') {
    return 'Escaneo pausado por un error inesperado. Se reanudará automáticamente.';
  }
  return 'Escaneo pausado (sin conexión). Se reanudará automáticamente.';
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
  dom.permissionStatus.textContent = '';
  dom.permissionPanel.style.display = 'flex';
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
  dom.permissionNote.textContent = PERMISSION_NOTE;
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
      hidePermissionPanel();
      showPermissionNote();
    }
  }).catch(() => {
    hidePermissionPanel();
    showPermissionNote();
  });
}

function notNowPermission() {
  hidePermissionPanel();
  showPermissionNote();
}

function prepareScanUI() {
  dom.emptyState.style.display = 'none';
  dom.loadingState.style.display = 'none';
  dom.btnScan.style.display = 'none';
  dom.btnCancel.style.display = 'inline-flex';
  dom.progressContainer.style.display = 'flex';
  dom.actionBar.style.display = 'flex';

  state.results = [];
  state.selectedIds = new Set();
  state.scanRunning = true;
  state.scanPaused = false;
  state.scanPausedReason = null;
  state.scanCompleted = false;

  dom.progressFill.style.width = '0%';
  dom.progressLabel.textContent = 'Iniciando escaneo...';
  updateScanActionLock();

  // Clear lists
  clearLists();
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
    showToast(resp.error || 'Error al iniciar el escaneo', 'error');
    return;
  }

  dom.statTotal.textContent = resp.total.toLocaleString();
  state.totalBookmarks = resp.total;

  startPollTimer();
}

async function cancelScan() {
  await chrome.runtime.sendMessage({ action: 'cancelScan' });
  state.scanRunning = false;
  state.scanPaused = false;
  state.scanPausedReason = null;
  stopPollTimer();
  showToast('Escaneo cancelado', '');
  resetUI();
  updateScanActionLock();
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
      state.totalBookmarks = stats.total;
      dom.statTotal.textContent = stats.total.toLocaleString();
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
    console.error('Error al actualizar datos:', err);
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

  if (state.results.filter((r) => r.severity >= 1).length === 0) {
    dom.actionBar.style.display = 'none';
  } else {
    dom.actionBar.style.display = 'flex';
  }
}

function handleProgress(msg) {
  const pct = msg.total > 0 ? Math.round((msg.checked / msg.total) * 100) : 0;
  dom.progressFill.style.width = `${pct}%`;
  if (msg.paused) {
    state.scanPaused = true;
    state.scanPausedReason = msg.pausedReason || 'offline';
    dom.progressLabel.textContent = getPausedLabel(state.scanPausedReason);
  } else {
    state.scanPaused = false;
    state.scanPausedReason = null;
    dom.progressLabel.textContent = `${msg.checked.toLocaleString()} / ${msg.total.toLocaleString()} (${pct}%)`;
  }

  dom.statChecked.textContent = msg.checked.toLocaleString();

  if (msg.results && msg.results.length > 0) {
    state.results = msg.results;
    renderStats();
  }
}

async function handleComplete(msg) {
  state.scanRunning = false;
  state.scanPaused = false;
  state.scanPausedReason = null;
  state.scanCompleted = true;
  state.results = msg.results || [];

  dom.progressFill.style.width = '100%';
  dom.progressLabel.textContent = `Completado: ${msg.checked.toLocaleString()} verificados`;

  dom.btnScan.textContent = 'Volver a escanear';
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

  const problemCount = state.results.filter(
    (r) => r.severity >= 2
  ).length;

  if (problemCount > 0) {
    showToast(
      `✨ Escaneo completo. ${problemCount} marcadores con problemas encontrados.`,
      'success'
    );
  } else {
    showToast('✅ Escaneo completo. Sin problemas graves.', 'success');
  }
}

// ---- Render: Stats ----
function renderStats() {
  const byType = groupByType(state.results);
  dom.statChecked.textContent = state.results.length.toLocaleString();
  dom.statDead.textContent = (byType.dead || []).length.toLocaleString();
  dom.statErrors.textContent = (byType.errors || []).length.toLocaleString();
  dom.statRedirects.textContent = (byType.redirects || []).length.toLocaleString();
  dom.statDupes.textContent = state.duplicates.length.toLocaleString();

  dom.badgeProblems.textContent = state.results.filter(r => r.severity >= 1).length;
  dom.badgeDuplicates.textContent = state.duplicates.length;
}

// ---- Render: Results by category ----
function renderResults() {
  const byType = groupByType(state.results);

  for (const type of TYPE_ORDER) {
    const items = byType[type] || [];
    const countEl = dom[`count${type.charAt(0).toUpperCase() + type.slice(1)}`];
    if (countEl) countEl.textContent = items.length;

    const listEl = dom[`list${type.charAt(0).toUpperCase() + type.slice(1)}`];
    if (!listEl) continue;

    listEl.replaceChildren();
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'bookmark-item';
      empty.style.color = 'var(--text-muted)';
      empty.style.fontSize = '12px';
      empty.style.padding = '8px 16px';
      empty.textContent = 'Ninguno';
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
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.className = 'bookmark-check';
  cb.value = item.bookmarkId;
  if (state.selectedIds.has(item.bookmarkId)) cb.checked = true;
  cb.addEventListener('change', () => updateSelection());
  div.appendChild(cb);

  // Info
  const info = document.createElement('div');
  info.className = 'bookmark-info';

  const title = document.createElement('div');
  title.className = 'bookmark-title';
  title.textContent = item.title || '(sin título)';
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
  badge.textContent = `${item.icon || ''} ${item.label || ''}`;
  div.appendChild(badge);

  return div;
}

function getStatusClass(item) {
  const section = TYPE_SECTIONS[item.type] || '';
  if (section === 'dead') return 'dead';
  if (section === 'errors') return 'error';
  if (section === 'redirects') return 'redirect';
  if (section === 'auth') return 'auth';
  if (section === 'ok') return 'ok';
  return 'default';
}

// ---- Render: Duplicates ----
function renderDuplicates() {
  dom.duplicatesList.replaceChildren();

  if (!state.duplicates || state.duplicates.length === 0) {
    dom.duplicatesEmpty.style.display = 'flex';
    if (dom.dupesToolbar) dom.dupesToolbar.style.display = 'none';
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

    // Header
    const header = document.createElement('div');
    header.className = 'duplicate-header';
    const countEl = document.createElement('span');
    countEl.className = 'dup-count';
    const kindLabel = group.kind === 'possible' ? 'Posible duplicado' : 'Duplicado exacto';
    countEl.textContent = `${group.count} copias · ${kindLabel}${allDead ? ' · todas caídas' : ''}`;
    header.appendChild(countEl);
    const urlEl = document.createElement('span');
    urlEl.className = 'dup-url';
    urlEl.textContent = group.normalizedUrl;
    header.appendChild(urlEl);
    groupEl.appendChild(header);

    // Items
    const items = document.createElement('div');
    items.className = 'duplicate-items';

    // Sort by dateAdded (oldest first = keep)
    const sorted = [...group.bookmarks].sort(
      (a, b) => (a.dateAdded || 0) - (b.dateAdded || 0)
    );

    sorted.forEach((bm, idx) => {
      const item = document.createElement('div');
      item.className = 'duplicate-item';

      if (idx === 0 && !allDead) {
        // Keep this one unless the scan confirmed every copy is dead.
        const badge = document.createElement('span');
        badge.className = 'keep-badge';
        badge.textContent = '✓ Conservar';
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
        item.appendChild(cb);
      }

      const title = document.createElement('span');
      title.className = 'dup-title';
      title.textContent = bm.title || '(sin título)';
      item.appendChild(title);

      const folder = document.createElement('span');
      folder.className = 'dup-folder';
      folder.textContent = bm.path ? bm.path[bm.path.length - 1] || 'raíz' : 'raíz';
      item.appendChild(folder);

      items.appendChild(item);
    });

    groupEl.appendChild(items);
    dom.duplicatesList.appendChild(groupEl);
  }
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

  dom.selectedCount.textContent = state.selectedIds.size.toLocaleString();
  const locked = isScanActive();
  dom.btnClean.disabled = locked || state.selectedIds.size === 0;
  if (dom.btnCleanDupes) dom.btnCleanDupes.disabled = locked;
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
    const label = duplicateInfo.protectedGroups === 1
      ? '1 grupo de duplicados'
      : `${duplicateInfo.protectedGroups} grupos de duplicados`;
    extra += ` Se conservará una copia de ${label}.`;
  }
  if (duplicateInfo.allDeadGroups > 0) {
    const label = duplicateInfo.allDeadGroups === 1
      ? '1 grupo de duplicados'
      : `${duplicateInfo.allDeadGroups} grupos de duplicados`;
    extra += ` Todos los marcadores de ${label} están confirmados como caídos: se eliminarán todas las copias, sin conservar ninguna.`;
  }

  dom.confirmText.textContent = `Se eliminarán ${count} marcador${count !== 1 ? 'es' : ''}.${extra} Podrás deshacerlo con «Deshacer». ¿Estás seguro?`;
  dom.confirmOverlay.style.display = 'flex';
}

function hideOverlay() {
  dom.confirmOverlay.style.display = 'none';
}

async function executeClean() {
  hideOverlay();

  const ids = Array.from(state.selectedIds);
  if (ids.length === 0) return;

  dom.btnClean.disabled = true;
  dom.btnClean.textContent = 'Eliminando...';

  try {
    const resp = await chrome.runtime.sendMessage({
      action: 'deleteBookmarks',
      ids: ids,
    });

    if (resp.success) {
      const outcome = formatDeleteResult(resp);
      showToast(outcome.message, outcome.type);

      if (resp.errors && resp.errors.length > 0) {
        console.warn('Errores al eliminar:', resp.errors);
      }

      // Reload stored results, duplicates and counters from the background.
      await refreshFromBackground();
    } else {
      showToast(`Error: ${resp.error}`, 'error');
    }
  } catch (err) {
    showToast(`Error al eliminar: ${err.message}`, 'error');
  }

  dom.btnClean.disabled = false;
  dom.btnClean.textContent = '🗑 Limpiar seleccionados';
}

// ---- Backup and undo ----
async function exportBackup() {
  if (!dom.btnExport) return;
  dom.btnExport.disabled = true;
  try {
    const resp = await chrome.runtime.sendMessage({ action: 'exportBackup' });
    if (!resp || !resp.success) {
      showToast(`Error al exportar: ${resp?.error || 'respuesta inválida'}`, 'error');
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
    showToast('💾 Respaldo exportado.', 'success');
  } catch (err) {
    showToast(`Error al exportar: ${err.message}`, 'error');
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
      console.warn('Errores al deshacer:', resp.errors);
    }
    if (resp && resp.success) {
      await refreshFromBackground();
    }
  } catch (err) {
    showToast(`Error al deshacer: ${err.message}`, 'error');
  } finally {
    await refreshUndoButton();
  }
}

// ---- Tabs ----
function switchTab(tab) {
  state.currentTab = tab;

  document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
  document.querySelectorAll('.tab-content').forEach((t) => t.classList.remove('active'));

  document.querySelector(`.tab[data-tab="${tab}"]`).classList.add('active');
  document.querySelector(`#tabContent-${tab}`).classList.add('active');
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
  dom.btnScan.textContent = state.scanCompleted ? 'Volver a escanear' : 'Escanear todo';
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
