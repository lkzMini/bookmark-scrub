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
  buildBookmarkBackupHtml,
} from '../lib/logic.js';

test('flattenBookmarks returns bookmarks with folder path', () => {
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

test('classifyStatus classifies 2xx, redirects and errors', () => {
  assert.equal(classifyStatus(200, 'https://a.test/', 'https://a.test/').type, 'ok');
  assert.equal(classifyStatus(200, 'https://b.test/', 'https://a.test/').type, 'redirected');
  assert.equal(classifyStatus(301, 'https://a.test/', 'https://a.test/').type, 'redirected');
  assert.equal(classifyStatus(404, 'https://a.test/', 'https://a.test/').type, 'not_found');
  assert.equal(classifyStatus(410, 'https://a.test/', 'https://a.test/').type, 'gone');
  assert.equal(classifyStatus(500, 'https://a.test/', 'https://a.test/').type, 'server_error');
});

test('classifyFetchError classifies errors', () => {
  assert.equal(classifyFetchError({ name: 'AbortError' }).type, 'timeout');
  assert.equal(classifyFetchError({ message: 'INVALID_URL' }).type, 'invalid_url');
  assert.equal(classifyFetchError({ message: 'Failed to fetch' }).type, 'network_error');
});

test('normalizeUrl canonicalizes host, scheme and trailing slash', () => {
  assert.equal(normalizeUrl('http://www.Example.com/path/?a=1'), 'https://example.com/path?a=1');
  assert.equal(normalizeUrl('https://example.com/'), 'https://example.com/');
});

test('findDuplicates groups bookmarks by normalized URL', () => {
  const bookmarks = [
    { id: '1', title: 'A', url: 'https://example.com/' },
    { id: '2', title: 'B', url: 'https://example.com/' },
    { id: '3', title: 'C', url: 'https://other.test/' },
  ];
  const groups = findDuplicates(bookmarks);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].count, 2);
  assert.equal(groups[0].bookmarks[0].id, '1');
});

test('escapeHtml escapes special characters', () => {
  assert.equal(escapeHtml(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
});

test('buildBookmarkBackupHtml produces importable HTML with escaped titles and URLs', () => {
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
