import test from 'node:test';
import assert from 'node:assert/strict';
import {
  flattenBookmarks,
  extractFolders,
  classifyStatus,
  classifyFetchError,
  normalizeUrl,
  findDuplicates,
  escapeHtml,
  formatUndoResult,
  formatDeleteResult,
  allBookmarksConfirmedDead,
  getDuplicateSelectionWarnings,
  SCAN_SCHEMA_VERSION,
  buildBookmarkBackupHtml,
  isHttpUrl,
  resultLabel,
} from '../lib/logic.js';
import { createFakeChrome } from './fake-chrome.js';

function useLocale(locale = 'en') {
  globalThis.chrome = createFakeChrome({ locale });
}

test('flattenBookmarks returns bookmarks with folder path', () => {
  useLocale('es');
  const tree = [
    {
      id: '0',
      title: '',
      children: [
        {
          id: '1',
          title: 'Bookmarks bar',
          children: [
            { id: '10', title: 'Example', url: 'https://example.com/' },
            {
              id: '11',
              title: 'Docs',
              children: [{ id: '12', title: '', url: 'https://docs.example.com/' }],
            },
          ],
        },
      ],
    },
  ];
  const bookmarks = flattenBookmarks(tree);
  assert.equal(bookmarks.length, 2);
  assert.equal(bookmarks[0].id, '10');
  assert.deepEqual(bookmarks[0].path, ['Bookmarks bar', 'Example']);
  assert.equal(bookmarks[1].title, '(sin título)');
  assert.deepEqual(bookmarks[1].path, ['Bookmarks bar', 'Docs']);

  const folders = extractFolders(tree);
  assert.deepEqual(folders.map((f) => f.id), ['1', '11']);
});

test('SCAN_SCHEMA_VERSION is a positive integer used to version stored results', () => {
  assert.ok(Number.isInteger(SCAN_SCHEMA_VERSION));
  assert.ok(SCAN_SCHEMA_VERSION >= 1);
});

test('classifyStatus ignores fragment-only differences when detecting redirects', () => {
  assert.equal(classifyStatus(200, 'https://a.test/page', 'https://a.test/page#section').type, 'ok');
  assert.equal(classifyStatus(200, 'https://a.test/page#other', 'https://a.test/page#section').type, 'ok');
  assert.equal(classifyStatus(200, 'https://a.test/other', 'https://a.test/page#section').type, 'redirected');
  assert.equal(classifyStatus(200, 'https://a.test/page#frag', 'https://a.test/page').type, 'ok');
});

test('classifyStatus only marks 404/410 as dead and everything else as unverified', () => {
  useLocale('es');
  assert.equal(classifyStatus(200, 'https://a.test/', 'https://a.test/').type, 'ok');
  assert.equal(classifyStatus(200, 'https://b.test/', 'https://a.test/').type, 'redirected');
  assert.equal(classifyStatus(301, 'https://a.test/', 'https://a.test/').type, 'redirected');
  assert.equal(classifyStatus(404, 'https://a.test/', 'https://a.test/').type, 'not_found');
  assert.equal(classifyStatus(410, 'https://a.test/', 'https://a.test/').type, 'gone');
  for (const status of [401, 403, 405, 429, 500, 502, 503]) {
    const result = classifyStatus(status, 'https://a.test/', 'https://a.test/');
    assert.equal(result.type, 'unverified');
    assert.match(resultLabel(result), /^No se pudo comprobar/);
    assert.notEqual(result.severity, 3);
  }
});

test('classifyFetchError never infers DNS, SSL or refused connections', () => {
  useLocale('es');
  const abort = classifyFetchError({ name: 'AbortError' });
  assert.equal(abort.type, 'unverified');
  assert.match(resultLabel(abort), /^No se pudo comprobar/);
  const invalid = classifyFetchError({ message: 'INVALID_URL' });
  assert.equal(invalid.type, 'invalid_url');
  for (const message of [
    'Failed to fetch',
    'net::ERR_NAME_NOT_RESOLVED',
    'net::ERR_CERT_AUTHORITY_INVALID',
    'net::ERR_CONNECTION_REFUSED',
  ]) {
    const result = classifyFetchError({ message });
    assert.equal(result.type, 'unverified');
    assert.match(resultLabel(result), /^No se pudo comprobar/);
    assert.doesNotMatch(resultLabel(result), /DNS|SSL|rechazada|resuelve/i);
  }
});

test('normalizeUrl canonicalizes host, scheme and trailing slash', () => {
  assert.equal(normalizeUrl('http://www.Example.com/path/?a=1'), 'https://example.com/path?a=1');
  assert.equal(normalizeUrl('https://example.com/'), 'https://example.com/');
});

test('normalizeUrl keeps query string and fragment', () => {
  assert.equal(
    normalizeUrl('http://www.example.com/page/?a=1#section'),
    'https://example.com/page?a=1#section'
  );
});

test('findDuplicates groups exact and possible duplicates', () => {
  const bookmarks = [
    { id: '1', title: 'A', url: 'https://example.com/' },
    { id: '2', title: 'B', url: 'https://example.com/' },
    { id: '3', title: 'C', url: 'https://other.test/' },
  ];
  const groups = findDuplicates(bookmarks);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].count, 2);
  assert.equal(groups[0].kind, 'exact');
  assert.equal(groups[0].bookmarks[0].id, '1');
});

test('findDuplicates marks scheme, www and trailing slash variants as possible', () => {
  useLocale('es');
  const variants = [
    { id: '1', title: 'A', url: 'https://example.com/page' },
    { id: '2', title: 'B', url: 'http://example.com/page/' },
    { id: '3', title: 'C', url: 'https://www.example.com/page' },
  ];
  const groups = findDuplicates(variants);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].kind, 'possible');
  assert.equal(groups[0].labelKey, 'duplicatePossible');
  assert.equal(resultLabel(groups[0]), 'Posible duplicado');
});

test('two URLs differing only by fragment are not duplicates', () => {
  const groups = findDuplicates([
    { id: '1', title: 'A', url: 'https://example.com/page#one' },
    { id: '2', title: 'B', url: 'https://example.com/page#two' },
  ]);
  assert.equal(groups.length, 0);
});

test('two URLs differing only by query string are not duplicates', () => {
  const groups = findDuplicates([
    { id: '1', title: 'A', url: 'https://example.com/page?a=1' },
    { id: '2', title: 'B', url: 'https://example.com/page?a=2' },
  ]);
  assert.equal(groups.length, 0);
});

test('escapeHtml escapes special characters', () => {
  assert.equal(escapeHtml(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
});

test('isHttpUrl only allows http and https', () => {
  assert.equal(isHttpUrl('http://example.com/'), true);
  assert.equal(isHttpUrl('https://example.com/'), true);
  assert.equal(isHttpUrl('javascript:alert(1)'), false);
  assert.equal(isHttpUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isHttpUrl('file:///C:/secret.txt'), false);
  assert.equal(isHttpUrl('chrome://settings'), false);
  assert.equal(isHttpUrl('not a url'), false);
});

test('formatUndoResult reports total failure, partial restore and success', () => {
  useLocale('es');
  const totalFailure = formatUndoResult({
    success: false,
    error: 'No se pudo restaurar ningún marcador (2 pendientes)',
    restored: 0,
    failed: 2,
  });
  assert.equal(totalFailure.type, 'error');
  assert.match(totalFailure.message, /No se pudo restaurar/);

  const partial = formatUndoResult({ success: true, restored: 1, failed: 1, partial: true });
  assert.equal(partial.type, 'error');
  assert.match(partial.message, /Se restauró 1/);
  assert.match(partial.message, /1 no se pudo restaurar/);

  const success = formatUndoResult({ success: true, restored: 2, failed: 0 });
  assert.equal(success.type, 'success');
  assert.match(success.message, /2 marcadores restaurados/);
});

test('formatDeleteResult reports how many were kept and why', () => {
  useLocale('es');
  const success = formatDeleteResult({ success: true, deleted: 2, deletedIds: ['1', '2'] });
  assert.equal(success.type, 'success');
  assert.match(success.message, /2 marcadores eliminados/);

  const partial = formatDeleteResult({
    success: true,
    deleted: 1,
    deletedIds: ['12'],
    skipped: [
      { id: '10', reason: 'duplicate_group' },
      { id: '11', reason: 'keep' },
    ],
    errors: [{ id: '999', error: 'Marcador no encontrado' }],
  });
  assert.equal(partial.type, 'error');
  assert.match(partial.message, /1 marcador eliminado/);
  assert.match(partial.message, /Se conservaron 3/);
  assert.match(partial.message, /1 por protección de duplicados/);
  assert.match(partial.message, /1 marcado para conservar/);
  assert.match(partial.message, /1 no se pudo eliminar/);

  const none = formatDeleteResult({
    success: true,
    deleted: 0,
    deletedIds: [],
    skipped: [{ id: '10', reason: 'duplicate_group' }],
    errors: [],
  });
  assert.equal(none.type, 'error');
  assert.match(none.message, /Se conservó 1/);
});

test('allBookmarksConfirmedDead requires stored dead results for every copy', () => {
  const deadResults = [
    { bookmarkId: '10', type: 'not_found' },
    { bookmarkId: '11', type: 'gone' },
    { bookmarkId: '12', type: 'invalid_url' },
  ];
  assert.equal(allBookmarksConfirmedDead(['10', '11', '12'], deadResults), true);
  assert.equal(allBookmarksConfirmedDead(['10', '11'], [
    { bookmarkId: '10', type: 'not_found' },
    { bookmarkId: '11', type: 'unverified' },
  ]), false);
  assert.equal(allBookmarksConfirmedDead(['10', '11'], [
    { bookmarkId: '10', type: 'not_found' },
  ]), false);
  assert.equal(allBookmarksConfirmedDead(['10'], []), false);
});

test('getDuplicateSelectionWarnings distinguishes all-dead from protected groups', () => {
  const duplicates = [
    { bookmarks: [{ id: '10' }, { id: '11' }] },
    { bookmarks: [{ id: '20' }, { id: '21' }] },
  ];
  const results = [
    { bookmarkId: '10', type: 'not_found' },
    { bookmarkId: '11', type: 'gone' },
    { bookmarkId: '20', type: 'not_found' },
    { bookmarkId: '21', type: 'ok' },
  ];
  const allSelected = getDuplicateSelectionWarnings(
    duplicates,
    new Set(['10', '11', '20', '21']),
    results
  );
  assert.deepEqual(allSelected, { allDeadGroups: 1, protectedGroups: 1 });

  const partialSelection = getDuplicateSelectionWarnings(
    duplicates,
    new Set(['10', '11', '20']),
    results
  );
  assert.deepEqual(partialSelection, { allDeadGroups: 1, protectedGroups: 0 });
});

test('buildBookmarkBackupHtml produces importable HTML with escaped titles and URLs', () => {
  useLocale('en');
  const html = buildBookmarkBackupHtml([
    {
      id: '0',
      title: '',
      children: [
        {
          id: '1',
          title: 'Docs & <More>',
          dateAdded: 1700000000000,
          children: [
            {
              id: '10',
              title: 'A <script> "x"',
              url: 'https://a.test/?x=1&y="2"',
              dateAdded: 1700000000000,
            },
          ],
        },
      ],
    },
  ]);
  assert.match(html, /^<!DOCTYPE NETSCAPE-Bookmark-file-1>/);
  assert.match(html, /<H1>Bookmarks<\/H1>/);
  assert.match(html, /Docs &amp; &lt;More&gt;/);
  assert.match(html, /A &lt;script&gt; &quot;x&quot;/);
  assert.match(html, /HREF="https:\/\/a\.test\/\?x=1&amp;y=&quot;2&quot;"/);
  assert.match(html, /ADD_DATE="1700000000"/);
});
