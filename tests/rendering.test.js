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

test('popup.js only sets href on elements that passed the http/https check', async () => {
  const source = await readFile(new URL('../popup.js', import.meta.url), 'utf8');
  assert.match(source, /import \{[^}]*isHttpUrl[^}]*\} from '\.\/lib\/logic\.js';/);
  assert.match(source, /document\.createElement\(isHttpUrl\(item\.url\) \? 'a' : 'div'\)/);
  const hrefAssignments = source.match(/\.href\s*=/g) || [];
  // Only the backup download anchor and the validated bookmark link.
  assert.equal(hrefAssignments.length, 2);
});
