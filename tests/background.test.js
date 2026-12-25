import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeChrome } from './fake-chrome.js';
import { loadBackground } from './helpers.js';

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

test('getBookmarks returns flattened bookmarks and folders from chrome.bookmarks', async () => {
  const fake = createFakeChrome();
  await loadBackground(fake);

  const response = await fake.__dispatchMessage({ action: 'getBookmarks' });
  assert.equal(response.success, true);
  assert.equal(response.bookmarks.length, 1);
  assert.equal(response.bookmarks[0].url, 'https://example.com/');
  assert.deepEqual(response.bookmarks[0].path, ['Bookmarks bar', 'Example']);
  assert.deepEqual(response.folders.map((f) => f.title), ['Bookmarks bar', 'Other bookmarks', 'Mobile bookmarks']);
});

test('getStats returns total bookmark count', async () => {
  const fake = createFakeChrome({
    tree: [
      {
        id: '0',
        title: '',
        children: [
          {
            id: '1',
            title: 'Bookmarks bar',
            children: [
              { id: '10', title: 'A', url: 'https://a.test/' },
              { id: '11', title: 'B', url: 'https://b.test/' },
            ],
          },
        ],
      },
    ],
  });
  await loadBackground(fake);

  const response = await fake.__dispatchMessage({ action: 'getStats' });
  assert.deepEqual(response, { success: true, total: 2 });
});

test('exportBackup returns HTML with all folders and bookmarks, escaping titles and URLs', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      {
        id: '20',
        title: 'Docs & <More>',
        children: [
          { id: '21', title: 'A <script> "x"', url: 'https://a.test/?x=1&y="2"' },
        ],
      },
      { id: '22', title: 'Second', url: 'https://b.test/' },
    ]),
  });
  await loadBackground(fake);

  const response = await fake.__dispatchMessage({ action: 'exportBackup' });
  assert.equal(response.success, true);
  assert.match(response.filename, /^bookmark-scrub-backup-\d{4}-\d{2}-\d{2}\.html$/);
  assert.match(response.html, /^<!DOCTYPE NETSCAPE-Bookmark-file-1>/);
  assert.match(response.html, /Docs &amp; &lt;More&gt;/);
  assert.match(response.html, /A &lt;script&gt; &quot;x&quot;/);
  assert.match(response.html, /HREF="https:\/\/a\.test\/\?x=1&amp;y=&quot;2&quot;"/);
  assert.match(response.html, /HREF="https:\/\/b\.test\/"/);
});

test('failed snapshot save deletes nothing', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
  });
  await loadBackground(fake);
  fake.__state.failNextStorageSet(1);

  const response = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['10'] });
  assert.equal(response.success, false);
  assert.equal(fake.__bookmarks().length, 2);
  assert.equal(fake.__storageObject().scrubUndoStack, undefined);
});

test('delete saves snapshot metadata and undo restores original folder and position', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
      { id: '12', title: 'C', url: 'https://c.test/' },
    ]),
  });
  await loadBackground(fake);

  const del = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['11'] });
  assert.equal(del.success, true);
  assert.equal(del.deleted, 1);
  assert.deepEqual(fake.__bookmarks().map((b) => b.id), ['10', '12']);

  const stack = fake.__storageObject().scrubUndoStack;
  assert.equal(stack.length, 1);
  assert.deepEqual(stack[0].items[0], {
    id: '11',
    title: 'B',
    url: 'https://b.test/',
    parentId: '1',
    index: 1,
    folderPath: ['Bookmarks bar'],
  });

  const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(undo.success, true);
  assert.equal(undo.restored, 1);
  const bookmarks = fake.__bookmarks();
  assert.deepEqual(bookmarks.map((b) => b.url), [
    'https://a.test/',
    'https://b.test/',
    'https://c.test/',
  ]);
  const restored = bookmarks[1];
  assert.equal(restored.parentId, '1');
  assert.equal(restored.index, 1);
  assert.equal(restored.title, 'B');
  assert.equal(fake.__storageObject().scrubUndoStack.length, 0);
});

test('undo still works after browser close (fresh service worker)', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
  });
  await loadBackground(fake);
  await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['11'] });
  assert.deepEqual(fake.__bookmarks().map((b) => b.id), ['10']);

  // Simulate the browser/service worker restarting with the same persistent storage.
  await loadBackground(fake);
  const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(undo.success, true);
  assert.equal(undo.restored, 1);
  assert.deepEqual(fake.__bookmarks().map((b) => b.url), ['https://a.test/', 'https://b.test/']);
});

test('undo restores into recovered folder when the original folder is gone', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      {
        id: '20',
        title: 'Temp',
        children: [
          { id: '21', title: 'Orphan', url: 'https://orphan.test/' },
        ],
      },
    ]),
  });
  await loadBackground(fake);

  await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['21'] });
  await chrome.bookmarks.removeTree('20');
  assert.equal(fake.__bookmarks().length, 0);

  const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(undo.success, true);
  assert.equal(undo.restored, 1);

  const recovered = fake.__findFolderByTitle('Bookmark Scrub - Recuperados');
  assert.ok(recovered);
  const bookmarks = fake.__bookmarks();
  assert.equal(bookmarks.length, 1);
  assert.equal(bookmarks[0].url, 'https://orphan.test/');
  assert.equal(bookmarks[0].parentId, recovered.id);
  assert.equal(bookmarks[0].title, 'Orphan');
});

test('keeps only the last 10 deletions for undo', async () => {
  const children = [];
  for (let i = 0; i < 11; i++) {
    children.push({ id: String(10 + i), title: `B${i}`, url: `https://b${i}.test/` });
  }
  const fake = createFakeChrome({ tree: makeTree(children) });
  await loadBackground(fake);

  for (let i = 0; i < 11; i++) {
    const resp = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: [String(10 + i)] });
    assert.equal(resp.success, true);
  }
  assert.equal(fake.__storageObject().scrubUndoStack.length, 10);
  assert.equal(fake.__bookmarks().length, 0);

  for (let i = 0; i < 10; i++) {
    const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
    assert.equal(undo.success, true);
    assert.equal(undo.restored, 1);
  }
  const remaining = fake.__bookmarks();
  assert.equal(remaining.length, 10);
  assert.ok(!remaining.some((b) => b.url === 'https://b0.test/'));
  assert.equal(fake.__storageObject().scrubUndoStack.length, 0);
});

test('deleteDuplicates never deletes every copy even if all ids are requested', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://dup.test/' },
      { id: '11', title: 'B', url: 'https://dup.test/' },
    ]),
  });
  await loadBackground(fake);

  const response = await fake.__dispatchMessage({
    action: 'deleteDuplicates',
    groups: [{ keepId: '10', removeIds: ['10', '11'] }],
  });
  assert.equal(response.success, true);
  assert.equal(response.deleted, 1);
  assert.ok(response.skipped.some((s) => s.id === '10' && s.reason === 'keep'));
  const remaining = fake.__bookmarks();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, '10');
});

test('deleteBookmarks never deletes every copy of a duplicate group', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://dup.test/' },
      { id: '11', title: 'B', url: 'https://dup.test/' },
    ]),
  });
  await loadBackground(fake);

  const response = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['10', '11'] });
  assert.equal(response.success, true);
  assert.equal(response.deleted, 1);
  assert.ok(response.skipped.some((s) => s.reason === 'duplicate_group'));
  assert.equal(fake.__bookmarks().length, 1);
});
