import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createFakeChrome } from './fake-chrome.js';
import { loadBackground } from './helpers.js';
import { classifyStatus, resultLabel } from '../lib/logic.js';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

function makeTree(barChildren, otherChildren = []) {
  return [
    {
      id: '0',
      title: '',
      children: [
        { id: '1', title: 'Bookmarks bar', children: barChildren },
        { id: '2', title: 'Other bookmarks', children: otherChildren },
      ],
    },
  ];
}

async function waitFor(check, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for condition');
}

function mockResponse(status, url, tracker = []) {
  return {
    status,
    url,
    body: {
      cancel: async () => {
        tracker.push('cancel');
      },
    },
  };
}

// -----------------------------------------------------------
// Restored bookmarks keep their last status until the next scan
// -----------------------------------------------------------

test('restored result labels show the checked-before-restoring marker in both languages', () => {
  const base = classifyStatus(404, 'https://a.test/', 'https://a.test/');
  for (const [locale, marker, expected] of [
    ['en', 'Checked before restoring', 'Not found (404) · Checked before restoring'],
    ['es', 'Verificado antes de restaurar', 'No existe (404) · Verificado antes de restaurar'],
  ]) {
    globalThis.chrome = createFakeChrome({ locale });
    const restored = { ...base, restoredBeforeScan: true };
    assert.equal(resultLabel(restored), expected);
    // The marker is never duplicated, even if a stored label already had it.
    assert.equal(resultLabel({ ...restored, label: expected }), expected);
    assert.equal(
      resultLabel({ label: 'Saved status', restoredBeforeScan: true }),
      `Saved status · ${marker}`
    );
  }
});

test('restored bookmarks keep their last status after undo until the next scan clears it', async () => {
  let aStatus = 404;
  const fake = createFakeChrome({
    locale: 'en',
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
  });
  const fetchMock = async (url) => mockResponse(url.includes('a.test') ? aStatus : 200, url);
  await loadBackground(fake, { fetch: fetchMock, online: true });
  await fake.__dispatchMessage({ action: 'startScan' });
  await waitFor(async () => {
    const progress = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return progress.completed ? progress : null;
  });

  const del = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['10'] });
  assert.deepEqual(del.deletedIds, ['10']);
  const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(undo.success, true);
  assert.equal(undo.restored, 1);
  const restored = undo.restoredItems[0].result;
  assert.equal(restored.type, 'not_found');
  assert.equal(restored.restoredBeforeScan, true);
  assert.equal(resultLabel(restored), 'Not found (404) · Checked before restoring');

  const stored = fake.__storageObject();
  const storedRestored = stored.scrubScanResults.find((r) => r.bookmarkId === undo.restoredItems[0].newId);
  assert.equal(storedRestored.restoredBeforeScan, true);
  assert.equal(storedRestored.type, 'not_found');

  // Reopening the popup or restarting the worker keeps the marker.
  await loadBackground(fake, { fetch: fetchMock, online: true });
  const reopened = await fake.__dispatchMessage({ action: 'getScanProgress' });
  const reopenedRestored = reopened.results.find((r) => r.bookmarkId === undo.restoredItems[0].newId);
  assert.equal(reopenedRestored.restoredBeforeScan, true);
  assert.equal(resultLabel(reopenedRestored), 'Not found (404) · Checked before restoring');

  // A new scan replaces the stored results and clears the marker.
  aStatus = 200;
  const started = await fake.__dispatchMessage({ action: 'startScan' });
  assert.equal(started.success, true);
  const completed = await waitFor(async () => {
    const progress = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return progress.completed && progress.results.length === 2 ? progress : null;
  });
  for (const result of completed.results) {
    assert.equal(result.restoredBeforeScan, undefined);
    assert.doesNotMatch(resultLabel(result), /Checked before restoring/);
  }
  for (const result of fake.__storageObject().scrubScanResults) {
    assert.equal(result.restoredBeforeScan, undefined);
  }
});

// -----------------------------------------------------------
// Every open page receives scan state changes
// -----------------------------------------------------------

test('background broadcasts active, paused, cancelled and completed scan states to every open page', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
  });
  let releaseFetch;
  const gate = new Promise((resolve) => { releaseFetch = resolve; });
  const fetchMock = async (url) => {
    await gate;
    return mockResponse(200, url);
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });

  await fake.__dispatchMessage({ action: 'startScan' });
  const started = fake.__state.sentMessages.filter(
    (msg) => msg.action === 'scanProgress' && msg.running === true
  );
  assert.ok(started.length >= 1, 'start scan broadcasts active state');
  assert.equal(started[0].paused, false);
  assert.equal(started[0].status, 'running');

  await fake.permissions.remove({ origins: ['http://*/*', 'https://*/*'] });
  const paused = await waitFor(() => {
    const messages = fake.__state.sentMessages.filter(
      (msg) => msg.action === 'scanProgress' && msg.paused === true
    );
    return messages.length > 0 ? messages[messages.length - 1] : null;
  });
  assert.equal(paused.running, false);
  assert.equal(paused.pausedReason, 'permission');

  releaseFetch();
  await waitFor(async () => {
    const progress = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return progress.paused ? progress : null;
  });

  const cancelled = await fake.__dispatchMessage({ action: 'cancelScan' });
  assert.equal(cancelled.cancelled, true);
  const cancelBroadcast = fake.__state.sentMessages.filter(
    (msg) => msg.action === 'scanProgress' && msg.status === 'cancelled'
  );
  assert.ok(cancelBroadcast.length >= 1, 'cancel broadcasts inactive state');
  const lastCancel = cancelBroadcast[cancelBroadcast.length - 1];
  assert.equal(lastCancel.running, false);
  assert.equal(lastCancel.paused, false);
  assert.equal(lastCancel.completed, false);

  // A normal scan completion broadcasts scanComplete with running false so
  // pages unlock their controls.
  const doneFake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
  });
  await loadBackground(doneFake, {
    fetch: async (url) => mockResponse(200, url),
    online: true,
  });
  await doneFake.__dispatchMessage({ action: 'startScan' });
  const completedBroadcast = await waitFor(() => {
    const messages = doneFake.__state.sentMessages.filter(
      (msg) => msg.action === 'scanComplete' && msg.completed === true
    );
    return messages.length > 0 ? messages[messages.length - 1] : null;
  });
  assert.equal(completedBroadcast.running, false);
  assert.equal(completedBroadcast.paused, false);
});

test('popup applies broadcast scan state and locks controls in every open page', async () => {
  const source = await read('popup.js');
  const listenerStart = source.indexOf('chrome.runtime.onMessage.addListener');
  assert.ok(listenerStart >= 0);
  const listener = source.slice(listenerStart, listenerStart + 400);
  assert.match(listener, /case 'scanProgress':\s*handleProgress\(msg\)/);

  const handleStart = source.indexOf('function handleProgress(msg)');
  const handleEnd = source.indexOf('async function handleComplete', handleStart);
  assert.ok(handleStart >= 0 && handleEnd > handleStart);
  const handleProgress = source.slice(handleStart, handleEnd);
  assert.match(handleProgress, /enterRemoteScanUI\(msg\)/);
  assert.match(handleProgress, /updateScanActionLock\(\)/);
  assert.match(handleProgress, /msg\.status === 'cancelled'[\s\S]*resetUI\(\)/);

  const enterStart = source.indexOf('function enterRemoteScanUI');
  const enterEnd = source.indexOf('async function syncWithBackground', enterStart);
  const enterRemote = source.slice(enterStart, enterEnd);
  assert.match(enterRemote, /state\.scanRunning = Boolean\(progress\.running\)/);
  assert.match(enterRemote, /state\.scanPaused = Boolean\(progress\.paused\)/);
  assert.match(enterRemote, /updateScanActionLock\(\)/);
});

// -----------------------------------------------------------
// Keyboard, dialog focus and ARIA
// -----------------------------------------------------------

test('both pages expose tab semantics, live regions and labelled modal dialogs', async () => {
  for (const file of ['popup.html', 'full.html']) {
    const html = await read(file);
    assert.match(html, /role="tablist"/);
    assert.match(html, /class="tab active"[^>]*role="tab"[^>]*aria-selected="true"/);
    assert.match(html, /class="tab"[^>]*role="tab"[^>]*aria-selected="false"[^>]*tabindex="-1"/);
    assert.match(html, /id="tabContent-problems"[^>]*role="tabpanel"[^>]*aria-labelledby="tabProblems"/);
    assert.match(html, /id="tabContent-duplicates"[^>]*role="tabpanel"[^>]*aria-labelledby="tabDuplicates"/);
    assert.match(html, /id="tabContent-all"[^>]*role="tabpanel"[^>]*aria-labelledby="tabAll"/);
    assert.match(html, /id="confirmOverlay"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*aria-labelledby="confirmTitle"[^>]*aria-describedby="confirmText"/);
    assert.match(html, /id="toast"[^>]*role="status"[^>]*aria-live="polite"/);
    assert.match(html, /id="progressLabel"[^>]*aria-live="polite"/);
    assert.match(html, /id="permissionStatus"[^>]*role="alert"/);
  }
});

test('popup handles tab arrows, Escape and dialog focus return', async () => {
  const source = await read('popup.js');
  assert.match(source, /import \{ handleDialogKeydown, restoreFocus \} from '\.\/lib\/a11y\.js';/);
  assert.match(source, /event\.key === 'ArrowRight'/);
  assert.match(source, /event\.key === 'ArrowLeft'/);
  assert.match(source, /button\.setAttribute\('aria-selected', active \? 'true' : 'false'\)/);
  assert.match(source, /button\.tabIndex = active \? 0 : -1/);

  const openStart = source.indexOf('function openConfirmDialog()');
  const openEnd = source.indexOf('function hideOverlay', openStart);
  const openBlock = source.slice(openStart, openEnd);
  assert.match(openBlock, /confirmTrigger = document\.activeElement/);
  assert.match(openBlock, /dom\.confirmOverlay\.style\.display = 'flex'/);
  assert.match(openBlock, /dom\.confirmCancel\.focus\(\)/);

  const hideStart = openEnd;
  const hideEnd = source.indexOf('function focusAfterCleanup', hideStart);
  const hideBlock = source.slice(hideStart, hideEnd);
  assert.match(hideBlock, /restoreFocus\(confirmTrigger\)/);
  assert.match(source, /handleDialogKeydown\(event, dom\.confirmOverlay, \(\) => hideOverlay\(\)\)/);
  assert.match(source, /hideOverlay\(\{ restore: false \}\)/);
  assert.match(source, /focusAfterCleanup\(\)/);
});

test('pages give keyboard focus a visible outline', async () => {
  for (const file of ['popup.css', 'full.css']) {
    const css = await read(file);
    assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--focus-ring\)/);
    assert.match(css, /outline-offset:\s*2px/);
  }
});

// -----------------------------------------------------------
// Contrast and no clipped text
// -----------------------------------------------------------

function parseVars(css) {
  const root = css.match(/:root\s*\{([^}]*)\}/);
  assert.ok(root, 'missing :root block');
  return Object.fromEntries(
    [...root[1].matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{3,6})/g)].map((match) => [match[1], match[2]])
  );
}

function parseHex(hex) {
  let value = hex.replace('#', '');
  if (value.length === 3) value = [...value].map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16));
}

function blend([r, g, b], alpha, [br, bg, bb]) {
  return [
    Math.round(r * alpha + br * (1 - alpha)),
    Math.round(g * alpha + bg * (1 - alpha)),
    Math.round(b * alpha + bb * (1 - alpha)),
  ];
}

function luminance(rgb) {
  const channels = rgb.map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(a, b) {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function ruleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `missing rule ${selector}`);
  return match[1];
}

function tintedRule(css, selector, vars) {
  const body = ruleBody(css, selector);
  const rgba = body.match(/background:\s*rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)/);
  const colorVar = body.match(/color:\s*var\(--([\w-]+)\)/);
  assert.ok(rgba && colorVar, `missing colors in ${selector}`);
  return {
    tint: [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])],
    alpha: Number(rgba[4]),
    color: parseHex(vars[colorVar[1]]),
  };
}

test('theme text, buttons and status badges meet at least 4.5:1 contrast', async () => {
  for (const file of ['popup.css', 'full.css']) {
    const css = await read(file);
    const vars = parseVars(css);
    for (const bgName of ['bg-primary', 'bg-secondary', 'bg-tertiary', 'bg-hover']) {
      const bg = parseHex(vars[bgName]);
      for (const textName of ['text-primary', 'text-secondary', 'text-muted']) {
        const ratio = contrast(parseHex(vars[textName]), bg);
        assert.ok(ratio >= 4.5, `${file}: ${textName} on ${bgName} is ${ratio.toFixed(2)}`);
      }
    }

    const white = [255, 255, 255];
    for (const [fg, bgName] of [
      [white, 'accent-strong'],
      [white, 'accent-strong-hover'],
      [white, 'danger'],
      [white, 'danger-hover'],
    ]) {
      const ratio = contrast(fg, parseHex(vars[bgName]));
      assert.ok(ratio >= 4.5, `${file}: white on ${bgName} is ${ratio.toFixed(2)}`);
    }

    // Disabled buttons use solid, readable colors instead of opacity.
    const disabled = ruleBody(css, '.btn:disabled');
    assert.match(disabled, /background:\s*var\(--bg-tertiary\)/);
    assert.match(disabled, /color:\s*var\(--text-secondary\)/);
    assert.doesNotMatch(disabled, /opacity/);

    const backgrounds = ['bg-primary', 'bg-secondary', 'bg-tertiary'].map((name) => parseHex(vars[name]));
    for (const selector of [
      '.status-dead',
      '.status-error',
      '.status-redirect',
      '.status-ok',
      '.duplicate-item .keep-badge',
    ]) {
      const { tint, alpha, color } = tintedRule(css, selector, vars);
      for (const bg of backgrounds) {
        const ratio = contrast(color, blend(tint, alpha, bg));
        assert.ok(ratio >= 4.5, `${file}: ${selector} contrast is ${ratio.toFixed(2)}`);
      }
    }

    for (const [selector, textVar, bgName] of [
      ['.tab.active', 'accent', 'bg-secondary'],
      ['.duplicate-header .dup-count', 'color-dupe', 'bg-tertiary'],
      ['.stat-dupes .stat-value', 'color-dupe', 'bg-secondary'],
      ['.stat-problem .stat-value', 'color-dead', 'bg-secondary'],
    ]) {
      const body = ruleBody(css, selector);
      assert.match(body, new RegExp(`color:\\s*var\\(--${textVar}\\)`));
      const ratio = contrast(parseHex(vars[textVar]), parseHex(vars[bgName]));
      assert.ok(ratio >= 4.5, `${file}: ${selector} contrast is ${ratio.toFixed(2)}`);
    }

    const activeBadge = ruleBody(css, '.tab.active .badge');
    assert.match(activeBadge, /background:\s*var\(--accent-strong\)/);
    assert.match(activeBadge, /color:\s*#fff/);
  }
});

test('no text is clipped or forced onto one line in either language', async () => {
  for (const file of ['popup.css', 'full.css']) {
    const css = await read(file);
    assert.doesNotMatch(css, /text-overflow:\s*ellipsis/);
    assert.doesNotMatch(css, /white-space:\s*nowrap/);

    for (const selector of [
      '.btn',
      '.bookmark-title',
      '.bookmark-path',
      '.bookmark-url',
      '.bookmark-status',
      '.redirect-new-url',
      '.progress-label',
      '.duplicate-item .dup-title',
      '.duplicate-item .dup-folder',
    ]) {
      const body = ruleBody(css, selector);
      assert.match(body, /overflow-wrap:\s*anywhere/, `${file}: ${selector} must wrap`);
      if (selector !== '.btn') {
        assert.doesNotMatch(body, /overflow:\s*hidden/, `${file}: ${selector} hides overflow`);
      }
    }

    for (const selector of [
      '#app-header',
      '.header-actions',
      '#progress-container',
      '#action-bar',
      '.action-buttons',
      '.duplicate-header',
      '.overlay-actions',
    ]) {
      assert.match(ruleBody(css, selector), /flex-wrap:\s*wrap/, `${file}: ${selector} must wrap`);
    }

    const main = ruleBody(css, '#main-content');
    assert.match(main, /min-height:\s*0/);
    assert.match(main, /overflow-y:\s*auto/);

    const overlay = ruleBody(css, '.overlay-content');
    assert.match(overlay, /max-height:\s*calc\(100vh - 32px\)/);
    assert.match(overlay, /overflow-y:\s*auto/);

    for (const selector of [
      '.header-left',
      '.action-info',
      '.section-title',
      '.bookmark-info',
      '.duplicate-header .dup-url',
      '.tab',
    ]) {
      assert.match(ruleBody(css, selector), /min-width:\s*0/, `${file}: ${selector} needs min-width: 0`);
    }

    const status = ruleBody(css, '.bookmark-status');
    assert.match(status, /max-width:\s*50%/);
  }
});

// -----------------------------------------------------------
// Unused code, styles and texts removed
// -----------------------------------------------------------

test('unused auth section, old selectors, styles and keys are removed', async () => {
  const en = JSON.parse(await read('_locales/en/messages.json'));
  const es = JSON.parse(await read('_locales/es/messages.json'));
  for (const catalog of [en, es]) {
    assert.equal(catalog.sectionAuth, undefined);
    assert.equal(catalog.selectAllFeminine, undefined);
  }
  for (const file of ['popup.html', 'full.html']) {
    const html = await read(file);
    assert.doesNotMatch(html, /section-auth|list-auth|count-auth|data-section="auth"/);
  }
  const source = await read('popup.js');
  assert.doesNotMatch(source, /totalBookmarks|currentTab|const \$\$|section === 'auth'|countAuth|listAuth/);
  assert.doesNotMatch(source, /auth_required|forbidden|rate_limited/);

  for (const file of ['popup.css', 'full.css']) {
    const css = await read(file);
    assert.doesNotMatch(css, /#selectedCount|\.status-auth|--color-auth|--accent-hover|--info/);
  }
  const popupCss = await read('popup.css');
  assert.doesNotMatch(popupCss, /bookmark-list::-webkit-scrollbar/);
});
