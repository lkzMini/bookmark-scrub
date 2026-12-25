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
  assert.match(source, /confirmados como caídos/);
  assert.match(source, /allBookmarksConfirmedDead/);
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

test('popup fits Chrome 800x600 limit without horizontal scrolling', async () => {
  const css = await readFile(new URL('../popup.css', import.meta.url), 'utf8');
  const bodyRule = css.match(/body\s*\{([^}]*)\}/);
  assert.ok(bodyRule);
  const width = bodyRule[1].match(/width:\s*(\d+)px/);
  const height = bodyRule[1].match(/height:\s*(\d+)px/);
  assert.ok(width && Number(width[1]) <= 800);
  assert.ok(height && Number(height[1]) <= 600);
  assert.match(bodyRule[1], /max-width:\s*100vw/);
  assert.match(bodyRule[1], /overflow-x:\s*hidden/);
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

test('popup.js only sets href on elements that passed the http/https check', async () => {
  const source = await readFile(new URL('../popup.js', import.meta.url), 'utf8');
  assert.match(source, /import \{[^}]*isHttpUrl[^}]*\} from '\.\/lib\/logic\.js';/);
  assert.match(source, /document\.createElement\(isHttpUrl\(item\.url\) \? 'a' : 'div'\)/);
  const hrefAssignments = source.match(/\.href\s*=/g) || [];
  // Only the backup download anchor and the validated bookmark link.
  assert.equal(hrefAssignments.length, 2);
});
