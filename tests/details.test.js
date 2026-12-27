import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createFakeChrome } from './fake-chrome.js';
import {
  flattenBookmarks,
  formatFolderPath,
  formatScanSummary,
  sortDuplicateGroup,
  summarizeResults,
} from '../lib/logic.js';
import { t } from '../lib/i18n.js';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const readJson = async (path) => JSON.parse(await read(path));

function useLocale(locale) {
  globalThis.chrome = createFakeChrome({ locale });
}

function ruleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `missing rule ${selector}`);
  return match[1];
}

function declaration(body, name, fallback = null) {
  const match = body.match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`));
  return match ? match[1].trim() : fallback;
}

function firstPx(value) {
  const match = String(value).match(/([\d.]+)px/);
  return match ? Number(match[1]) : 0;
}

test('select-dead, select-duplicates and deselect-all use secondary button styling', async () => {
  for (const file of ['popup.html', 'full.html']) {
    const html = await read(file);
    for (const id of ['btnSelectDead', 'btnSelectDupes', 'btnDeselectAll']) {
      const match = html.match(new RegExp(`<button id="${id}"[^>]*class="([^"]*)"`));
      assert.ok(match, `${file} ${id} missing`);
      const classes = match[1].split(/\s+/);
      for (const name of ['btn', 'btn-secondary', 'btn-sm']) {
        assert.ok(classes.includes(name), `${file} ${id} must include ${name}`);
      }
    }
  }

  for (const file of ['popup.css', 'full.css']) {
    const css = await read(file);
    const secondary = ruleBody(css, '.btn-secondary');
    assert.match(secondary, /background:\s*var\(--bg-tertiary\)/);
    assert.match(secondary, /color:\s*var\(--text-primary\)/);
    assert.match(css, /\.btn-secondary:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--bg-hover\)/);
    assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--focus-ring\)/);
    const disabled = ruleBody(css, '.btn:disabled');
    assert.match(disabled, /background:\s*var\(--bg-tertiary\)/);
    assert.match(disabled, /color:\s*var\(--text-secondary\)/);
    assert.match(disabled, /cursor:\s*not-allowed/);
  }
});

test('Clean selected in the duplicates tab starts disabled and follows duplicate selection', async () => {
  for (const file of ['popup.html', 'full.html']) {
    const html = await read(file);
    const button = html.match(/<button id="btnCleanDupes"[^>]*>/);
    assert.ok(button, `${file} #btnCleanDupes missing`);
    assert.match(button[0], /\sdisabled(?:\s|>)/, `${file} #btnCleanDupes must start disabled`);
  }

  const source = await read('popup.js');
  assert.match(
    source,
    /function hasDuplicateSelection\(\)\s*\{\s*return document\.querySelectorAll\('\.dupe-check:checked'\)\.length > 0;/
  );

  const lockStart = source.indexOf('function updateScanActionLock()');
  const lockEnd = source.indexOf('function updatePausedPermissionUI()', lockStart);
  assert.ok(lockStart >= 0 && lockEnd > lockStart);
  assert.match(
    source.slice(lockStart, lockEnd),
    /dom\.btnCleanDupes\.disabled = locked \|\| !hasDuplicateSelection\(\)/
  );

  const selectionStart = source.indexOf('function updateSelection()');
  const selectionEnd = source.indexOf('function toggleSelectAll(', selectionStart);
  assert.ok(selectionStart >= 0 && selectionEnd > selectionStart);
  assert.match(
    source.slice(selectionStart, selectionEnd),
    /dom\.btnCleanDupes\.disabled = locked \|\| !hasDuplicateSelection\(\)/
  );

  const renderStart = source.indexOf('function renderDuplicates()');
  const renderEnd = source.indexOf('// ---- Render: All bookmarks', renderStart);
  assert.ok(renderStart >= 0 && renderEnd > renderStart);
  const renderBlock = source.slice(renderStart, renderEnd);
  assert.match(source, /function updateDuplicateCleanButton\(\)\s*\{[\s\S]*?isScanActive\(\) \|\| !hasDuplicateSelection\(\)/);
  assert.ok(
    (renderBlock.match(/updateDuplicateCleanButton\(\)/g) || []).length >= 2,
    'renderDuplicates must resync the duplicates button for empty and non-empty lists'
  );
});

test('duplicate rows show the folder path instead of the bookmark title', async () => {
  const bookmarks = flattenBookmarks([
    {
      id: '0',
      title: '',
      children: [
        {
          id: '1',
          title: 'Bookmarks bar',
          children: [
            {
              id: '2',
              title: 'Lab',
              children: [
                { id: '10', title: 'My bookmark', url: 'https://a.test/' },
              ],
            },
          ],
        },
      ],
    },
  ]);
  const bookmark = bookmarks[0];
  assert.equal(bookmark.path[bookmark.path.length - 1], 'My bookmark');

  useLocale('en');
  assert.equal(formatFolderPath(bookmark), 'Bookmarks bar › Lab');
  assert.equal(formatFolderPath({ path: ['Bookmarks bar', 'Lab', 'Old title'] }), 'Bookmarks bar › Lab');
  assert.equal(formatFolderPath({ folderPath: [] }), 'root');
  useLocale('es');
  assert.equal(formatFolderPath({ folderPath: [] }, t), 'raíz');

  const source = await read('popup.js');
  const renderStart = source.indexOf('function renderDuplicates()');
  const renderEnd = source.indexOf('// ---- Render: All bookmarks', renderStart);
  const renderBlock = source.slice(renderStart, renderEnd);
  assert.match(renderBlock, /folder\.textContent = formatFolderPath\(bm, t\)/);
  assert.doesNotMatch(renderBlock, /bm\.path\[bm\.path\.length - 1\]/);
});

test('duplicate group heading shows the real URL of the kept bookmark', async () => {
  const group = {
    normalizedUrl: 'https://a.test/',
    bookmarks: [
      { id: '11', title: 'Newer https', url: 'https://a.test/', dateAdded: 2000 },
      { id: '10', title: 'Older http', url: 'http://a.test/', dateAdded: 1000 },
    ],
  };
  const sorted = sortDuplicateGroup(group);
  assert.deepEqual(sorted.map((bookmark) => bookmark.id), ['10', '11']);
  assert.equal(sorted[0].url, 'http://a.test/');

  const source = await read('popup.js');
  const renderStart = source.indexOf('function renderDuplicates()');
  const renderEnd = source.indexOf('// ---- Render: All bookmarks', renderStart);
  const renderBlock = source.slice(renderStart, renderEnd);
  assert.match(renderBlock, /const sorted = sortDuplicateGroup\(group\);/);
  assert.match(renderBlock, /const kept = sorted\[0\];/);
  assert.match(renderBlock, /urlEl\.textContent = kept\?\.url \|\| group\.normalizedUrl;/);
  assert.doesNotMatch(renderBlock, /urlEl\.textContent = group\.normalizedUrl;/);
  assert.doesNotMatch(renderBlock, /\[\.\.\.group\.bookmarks\]\.sort/);
});

test('scan-complete toast uses the Problems count and reports dead links', async () => {
  const results = [
    { bookmarkId: '1', type: 'not_found', severity: 3 },
    { bookmarkId: '2', type: 'unverified', severity: 1 },
    { bookmarkId: '3', type: 'redirected', severity: 1 },
    { bookmarkId: '4', type: 'unverified', severity: 1 },
    { bookmarkId: '5', type: 'ok', severity: 0 },
    { bookmarkId: '6', type: 'skipped', severity: 0 },
  ];
  assert.deepEqual(summarizeResults(results), { review: 4, dead: 1 });

  useLocale('en');
  assert.equal(formatScanSummary(4, 1), 'Scan complete: 4 to review, 1 dead.');
  assert.equal(formatScanSummary(1, 1), 'Scan complete: 1 to review, 1 dead.');
  assert.equal(formatScanSummary(1, 0), 'Scan complete: 1 to review, 0 dead.');
  assert.equal(formatScanSummary(2, 2), 'Scan complete: 2 to review, 2 dead.');
  useLocale('es');
  assert.equal(formatScanSummary(4, 1), 'Escaneo completo: 4 para revisar, 1 caído.');
  assert.equal(formatScanSummary(1, 0), 'Escaneo completo: 1 para revisar, 0 caídos.');
  assert.equal(formatScanSummary(2, 2), 'Escaneo completo: 2 para revisar, 2 caídos.');

  const source = await read('popup.js');
  const completeStart = source.indexOf('async function handleComplete(msg)');
  const completeEnd = source.indexOf('// ---- Render: Stats ----', completeStart);
  assert.ok(completeStart >= 0 && completeEnd > completeStart);
  const completeBlock = source.slice(completeStart, completeEnd);
  assert.doesNotMatch(completeBlock, /severity >= 2/);
  assert.match(completeBlock, /const \{ review, dead \} = summarizeResults\(state\.results\);/);
  assert.match(completeBlock, /showToast\(formatScanSummary\(review, dead\), 'success'\)/);

  const statsStart = source.indexOf('function renderStats()');
  const statsEnd = source.indexOf('// ---- Render: Results by category', statsStart);
  const statsBlock = source.slice(statsStart, statsEnd);
  assert.match(statsBlock, /const summary = summarizeResults\(state\.results\);/);
  assert.match(statsBlock, /dom\.badgeProblems\.textContent = formatNumber\(summary\.review\);/);
  assert.match(statsBlock, /dom\.statDead\.textContent = formatNumber\(summary\.dead\);/);

  for (const path of ['_locales/en/messages.json', '_locales/es/messages.json']) {
    const catalog = await readJson(path);
    assert.equal(catalog.scanCompleteProblemsOne, undefined);
    assert.equal(catalog.scanCompleteProblemsOther, undefined);
  }
});

test('welcome hint has no hardcoded bookmark count', async () => {
  for (const path of ['_locales/en/messages.json', '_locales/es/messages.json']) {
    const catalog = await readJson(path);
    assert.ok(catalog.emptyHint.message.length > 0);
    assert.doesNotMatch(catalog.emptyHint.message, /1700|~/);
    assert.doesNotMatch(catalog.emptyHint.message, /\d/);
  }
  for (const file of ['popup.html', 'full.html']) {
    const html = await read(file);
    assert.doesNotMatch(html, /1700/);
    assert.match(html, /id="empty-state"[\s\S]*data-i18n="emptyHint"/);
  }
});

test('statistics labels never split words and fit at 800px in both languages', async () => {
  const labels = ['statTotal', 'statChecked', 'statDead', 'statErrors', 'statRedirects', 'statDupes'];
  const catalogs = [
    await readJson('_locales/en/messages.json'),
    await readJson('_locales/es/messages.json'),
  ];

  for (const file of ['popup.css', 'full.css']) {
    const css = await read(file);
    const statLabel = ruleBody(css, '.stat-label');
    assert.match(statLabel, /overflow-wrap:\s*normal/);
    assert.match(statLabel, /word-break:\s*normal/);
    assert.match(statLabel, /hyphens:\s*none/);
    assert.doesNotMatch(statLabel, /overflow-wrap:\s*anywhere/);
    assert.doesNotMatch(statLabel, /word-break:\s*break-(?:word|all)/);

    const statsBar = ruleBody(css, '#stats-bar');
    const stat = ruleBody(css, '.stat');
    const barPadding = declaration(statsBar, 'padding').split(/\s+/);
    const barPaddingX = barPadding.length > 1 ? firstPx(barPadding[1]) : firstPx(barPadding[0]);
    const statPadding = declaration(stat, 'padding').split(/\s+/);
    const statPaddingX = statPadding.length > 1 ? firstPx(statPadding[1]) : firstPx(statPadding[0]);
    const fontSize = firstPx(declaration(statLabel, 'font-size'));
    const letterSpacing = firstPx(declaration(statLabel, 'letter-spacing', '0px'));
    assert.ok(fontSize >= 12);

    const perStatWidth = (800 - barPaddingX * 2) / 6;
    const contentWidth = perStatWidth - statPaddingX * 2 - 1;
    for (const catalog of catalogs) {
      for (const key of labels) {
        const text = catalog[key].message;
        // Conservative estimate for uppercase bold text with letter spacing.
        const estimated = [...text].length * fontSize * 0.66 + Math.max(0, [...text].length - 1) * letterSpacing;
        assert.ok(
          estimated <= contentWidth,
          `${file}: "${text}" (${estimated.toFixed(1)}px) must fit in ${contentWidth.toFixed(1)}px without splitting`
        );
      }
    }
  }
});

test('compact popup layout shows at least 3 results at 800x600 with no text below 12px', async () => {
  for (const file of ['popup.css', 'full.css']) {
    const css = await read(file);
    for (const match of css.matchAll(/font-size:\s*([\d.]+)px/g)) {
      assert.ok(Number(match[1]) >= 12, `${file}: font-size ${match[1]}px is below 12px`);
    }
  }

  const css = await read('popup.css');
  const rule = (selector) => ruleBody(css, selector);

  const header = rule('#app-header');
  const headerBtn = rule('#app-header .btn');
  const headerPadY = firstPx(declaration(header, 'padding'));
  const headerBtnPadY = firstPx(declaration(headerBtn, 'padding'));
  const headerBtnFont = firstPx(declaration(headerBtn, 'font-size'));
  const logoFont = firstPx(declaration(rule('.logo'), 'font-size'));
  const headerHeight = headerPadY * 2 + Math.max(logoFont, headerBtnFont * 1.25 + headerBtnPadY * 2) + 1;

  const statsBar = rule('#stats-bar');
  const stat = rule('.stat');
  const statValue = rule('.stat-value');
  const statLabel = rule('.stat-label');
  const statsHeight =
    firstPx(declaration(statsBar, 'padding')) * 2 +
    firstPx(declaration(stat, 'padding')) * 2 +
    firstPx(declaration(statValue, 'font-size')) * Number(declaration(statValue, 'line-height', '1.2')) +
    firstPx(declaration(statLabel, 'margin-top', '0px')) +
    firstPx(declaration(statLabel, 'font-size')) * Number(declaration(statLabel, 'line-height', '1.3')) +
    1;

  const tab = rule('.tab');
  const tabsHeight =
    firstPx(declaration(tab, 'padding')) * 2 +
    firstPx(declaration(tab, 'font-size')) * 1.5 +
    3 + 2;

  const actionBar = rule('#action-bar');
  const actionBtn = rule('#action-bar .btn');
  const actionHeight =
    firstPx(declaration(actionBar, 'padding')) * 2 +
    firstPx(declaration(actionBtn, 'padding')) * 2 +
    firstPx(declaration(actionBtn, 'font-size')) * 1.25 +
    2;

  const mainHeight = 600 - headerHeight - statsHeight - tabsHeight - actionHeight;

  const sectionHeader = rule('.section-header');
  const sectionTitle = rule('.section-title');
  const sectionHeaderHeight =
    firstPx(declaration(sectionHeader, 'padding')) * 2 +
    firstPx(declaration(sectionTitle, 'font-size')) * 1.5;
  const sectionActions = rule('.section-actions');
  const selectLabel = rule('.select-all-label');
  const sectionActionsHeight =
    firstPx(declaration(sectionActions, 'padding')) * 2 +
    firstPx(declaration(selectLabel, 'font-size')) * 1.5 + 1;
  const item = rule('.bookmark-item');
  const title = rule('.bookmark-title');
  const path = rule('.bookmark-path');
  const url = rule('.bookmark-url');
  const itemHeight =
    firstPx(declaration(item, 'padding')) * 2 +
    firstPx(declaration(title, 'font-size')) * Number(declaration(title, 'line-height', '1.35')) +
    firstPx(declaration(path, 'font-size')) * Number(declaration(path, 'line-height', '1.35')) +
    firstPx(declaration(path, 'margin-top', '0px')) +
    firstPx(declaration(url, 'font-size')) * Number(declaration(url, 'line-height', '1.35')) +
    firstPx(declaration(url, 'margin-top', '0px')) +
    1;

  // Worst case for three visible results: two open sections (dead + errors).
  const neededForThreeResults =
    2 * (sectionHeaderHeight + sectionActionsHeight) + 3 * itemHeight;
  assert.ok(
    mainHeight >= neededForThreeResults,
    `main area ${mainHeight.toFixed(1)}px must fit 3 results (${neededForThreeResults.toFixed(1)}px)`
  );
  assert.ok(mainHeight >= 330, `main area ${mainHeight.toFixed(1)}px is too small`);
});
