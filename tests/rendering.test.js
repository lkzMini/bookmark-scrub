import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('popup.js does not use innerHTML or HTML-string insertion APIs', async () => {
  const source = await readFile(new URL('../popup.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test('confirmation dialog mentions the all-dead duplicate exception', async () => {
  const source = await readFile(new URL('../popup.js', import.meta.url), 'utf8');
  assert.match(source, /getDuplicateSelectionWarnings/);
  assert.match(source, /confirmAllDeadOne/);
  assert.match(source, /confirmAllDeadOther/);
  assert.match(source, /allBookmarksConfirmedDead/);
  const es = JSON.parse(await readFile(new URL('../_locales/es/messages.json', import.meta.url), 'utf8'));
  const en = JSON.parse(await readFile(new URL('../_locales/en/messages.json', import.meta.url), 'utf8'));
  assert.match(es.confirmAllDeadOther.message, /confirmados como caídos/);
  assert.match(en.confirmAllDeadOther.message, /confirmed dead/);
});

test('executeClean reports kept bookmarks and refreshes all views from background', async () => {
  const source = await readFile(new URL('../popup.js', import.meta.url), 'utf8');
  assert.match(source, /formatDeleteResult/);
  assert.match(source, /async function refreshFromBackground/);
  assert.match(source, /await refreshFromBackground\(/);
  assert.match(source, /renderStats\(\);\s*renderResults\(\);\s*renderDuplicates\(\);\s*renderAllBookmarks\(\);/);
  assert.match(source, /selectAllDupes\.checked = false/);
  assert.doesNotMatch(source, /state\.results = state\.results\.filter\(\(r\) => !removedSet/);
});

test('undo refreshes results, duplicates, counters and clears selections', async () => {
  const source = await readFile(new URL('../popup.js', import.meta.url), 'utf8');
  const undoStart = source.indexOf('async function undoLastDeletion()');
  assert.ok(undoStart >= 0);
  const undoBlock = source.slice(undoStart, source.indexOf('// ---- Tabs ----', undoStart));
  assert.match(undoBlock, /refreshFromBackground/);
  assert.match(source, /selectedIds = new Set\(\)/);
});

test('popup has a fixed 800x600 body and no viewport or percentage sizing on html/body', async () => {
  const css = (await readFile(new URL('../popup.css', import.meta.url), 'utf8'))
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const bodyRule = css.match(/(?:^|\n)body\s*\{([^}]*)\}/);
  assert.ok(bodyRule, 'body rule is missing');
  assert.match(bodyRule[1], /(?:^|;)\s*width:\s*800px\s*;/);
  assert.match(bodyRule[1], /(?:^|;)\s*height:\s*600px\s*;/);
  assert.doesNotMatch(bodyRule[1], /max-width|max-height/);
  assert.match(bodyRule[1], /overflow-x:\s*hidden/);

  // Chrome sizes the toolbar popup from its content, so html/body must not
  // depend on viewport units or percentages.
  const topLevelRules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  for (const [, selector, declarations] of topLevelRules) {
    const selectors = selector.split(',').map((part) => part.trim());
    if (!selectors.includes('html') && !selectors.includes('body')) continue;
    const sizeDeclarations = [...declarations.matchAll(
      /(?:^|;)\s*((?:min-|max-)?(?:width|height)|inline-size|block-size)\s*:\s*([^;]+)/g
    )];
    for (const [, property, value] of sizeDeclarations) {
      assert.doesNotMatch(value, /\d(?:vw|vh|vmin|vmax|dvw|dvh|svh|lvh)\b|%|vw|vh/i,
        `${selector.trim()} ${property} must not use viewport units or percentages: ${value}`);
    }
  }
  for (const [, selector, declarations] of topLevelRules) {
    const selectors = selector.split(',').map((part) => part.trim());
    if (!selectors.includes('html') && !selectors.includes('body')) continue;
    assert.doesNotMatch(declarations, /\b\d+(?:\.\d+)?(?:vw|vh|vmin|vmax|dvw|dvh|svh|lvh)\b/);
    assert.doesNotMatch(declarations, /:\s*[^;]*%/);
  }
});

test('toast does not cover the bottom action buttons', async () => {
  for (const file of ['popup.css', 'full.css']) {
    const css = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    const toastRule = css.match(/\.toast\s*\{([^}]*)\}/);
    assert.ok(toastRule, file);
    const bottom = toastRule[1].match(/bottom:\s*(\d+)px/);
    assert.ok(bottom && Number(bottom[1]) >= 80, `${file} toast bottom`);
  }
});

test('quick select buttons for errors and redirects are removed', async () => {
  for (const file of ['popup.html', 'full.html']) {
    const html = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(html, /btnSelectErrors|btnSelectRedirects/);
    assert.doesNotMatch(html, /Seleccionar errores|Seleccionar redirecciones/);
  }
  const source = await readFile(new URL('../popup.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /btnSelectErrors|btnSelectRedirects/);
});

test('loading completed results hides empty state and shows action bar', async () => {
  const source = await readFile(new URL('../popup.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function loadCachedResults()');
  assert.ok(start >= 0);
  const end = source.indexOf('// ---- Scanning ----', start);
  const block = source.slice(start, end);

  const completedStart = block.indexOf('if (progress.completed && progress.results.length > 0)');
  const runningStart = block.indexOf('if (progress.running || progress.paused)');
  assert.ok(completedStart >= 0 && runningStart > completedStart);
  const completedBlock = block.slice(completedStart, runningStart);
  assert.match(completedBlock, /dom\.emptyState\.style\.display = 'none'/);
  assert.match(completedBlock, /dom\.actionBar\.style\.display = 'flex'/);

  const emptyBranch = block.slice(block.indexOf('// No previous data'));
  assert.match(emptyBranch, /dom\.emptyState\.style\.display = 'flex'/);
  assert.match(emptyBranch, /dom\.actionBar\.style\.display = 'none'/);

  for (const file of ['popup.html', 'full.html']) {
    const html = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(html, /id="empty-state"/);
    assert.match(html, /id="action-bar"[^>]*style="display:none"/);
  }
});

test('delete and undo buttons are locked while a scan is running or paused', async () => {
  const source = await readFile(new URL('../popup.js', import.meta.url), 'utf8');
  assert.match(source, /function isScanActive\(\)/);
  assert.match(source, /dom\.btnUndo\.disabled = true/);
  assert.match(source, /dom\.btnCleanDupes\.disabled = locked/);
  assert.match(source, /dom\.btnClean\.disabled = locked \|\| state\.selectedIds\.size === 0/);
  assert.match(source, /refreshUndoButton[\s\S]*isScanActive\(\)/);
  assert.match(source, /handleComplete[\s\S]*updateScanActionLock\(\)/);
  assert.match(source, /cancelScan[\s\S]*updateScanActionLock\(\)/);
});

test('popup.js only sets href on elements that passed the http/https check', async () => {
  const source = await readFile(new URL('../popup.js', import.meta.url), 'utf8');
  assert.match(source, /import \{[^}]*isHttpUrl[^}]*\} from '\.\/lib\/logic\.js';/);
  assert.match(source, /document\.createElement\(isHttpUrl\(item\.url\) \? 'a' : 'div'\)/);
  const hrefAssignments = source.match(/\.href\s*=/g) || [];
  // Only the backup download anchor and the validated bookmark link.
  assert.equal(hrefAssignments.length, 2);
});
