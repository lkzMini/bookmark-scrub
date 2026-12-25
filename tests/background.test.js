import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeChrome } from './fake-chrome.js';
import { loadBackground, setOnline } from './helpers.js';
import { SCAN_SCHEMA_VERSION } from '../lib/logic.js';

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

async function waitFor(check, timeoutMs = 1500) {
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

test('exportBackup reports failure when bookmarks cannot be read', async () => {
  const fake = createFakeChrome();
  await loadBackground(fake);
  fake.bookmarks.getTree = async () => {
    throw new Error('read failed');
  };
  const response = await fake.__dispatchMessage({ action: 'exportBackup' });
  assert.equal(response.success, false);
  assert.match(response.error, /read failed/);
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

test('undo keeps pending items when restoring fails and reports failure', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
  });
  await loadBackground(fake);
  await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['11'] });

  const originalCreate = fake.bookmarks.create.bind(fake.bookmarks);
  fake.bookmarks.create = async () => {
    throw new Error('create failed');
  };

  const failed = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(failed.success, false);
  assert.equal(failed.restored, 0);
  assert.equal(failed.failed, 1);
  assert.match(failed.error, /restaurar/i);
  assert.equal(fake.__bookmarks().length, 1);
  const stack = fake.__storageObject().scrubUndoStack;
  assert.equal(stack.length, 1);
  assert.equal(stack[0].items.length, 1);
  assert.equal(stack[0].items[0].url, 'https://b.test/');

  fake.bookmarks.create = originalCreate;
  const retry = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(retry.success, true);
  assert.equal(retry.restored, 1);
  assert.equal(retry.failed, 0);
  assert.equal(fake.__bookmarks().length, 2);
  assert.equal(fake.__storageObject().scrubUndoStack.length, 0);
});

test('undo keeps only failed items on partial restore', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
      { id: '12', title: 'C', url: 'https://c.test/' },
    ]),
  });
  await loadBackground(fake);
  await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['11', '12'] });

  const originalCreate = fake.bookmarks.create.bind(fake.bookmarks);
  fake.bookmarks.create = async (bookmark) => {
    if (bookmark.url === 'https://c.test/') throw new Error('create failed');
    return originalCreate(bookmark);
  };

  const partial = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(partial.success, true);
  assert.equal(partial.restored, 1);
  assert.equal(partial.failed, 1);
  assert.equal(partial.partial, true);
  const stack = fake.__storageObject().scrubUndoStack;
  assert.equal(stack.length, 1);
  assert.equal(stack[0].items.length, 1);
  assert.equal(stack[0].items[0].url, 'https://c.test/');
  assert.equal(fake.__bookmarks().filter((b) => b.url === 'https://b.test/').length, 1);

  fake.bookmarks.create = originalCreate;
  const retry = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(retry.success, true);
  assert.equal(retry.restored, 1);
  assert.equal(fake.__bookmarks().filter((b) => b.url === 'https://c.test/').length, 1);
  assert.equal(fake.__storageObject().scrubUndoStack.length, 0);
});

test('concurrent undo calls restore the same bookmark only once', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
  });
  await loadBackground(fake);
  await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['11'] });

  const [first, second] = await Promise.all([
    fake.__dispatchMessage({ action: 'undoLastDeletion' }),
    fake.__dispatchMessage({ action: 'undoLastDeletion' }),
  ]);

  assert.equal([first, second].filter((r) => r.success).length, 1);
  assert.equal(fake.__bookmarks().filter((b) => b.url === 'https://b.test/').length, 1);
  assert.equal(fake.__bookmarks().length, 2);
});

test('concurrent deletes and undos run through a single queue', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
  });
  await loadBackground(fake);

  const [del1, del2] = await Promise.all([
    fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['11'] }),
    fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['11'] }),
  ]);
  assert.equal(del1.deleted + del2.deleted, 1);
  assert.equal(fake.__bookmarks().filter((b) => b.url === 'https://b.test/').length, 0);
  assert.equal(fake.__storageObject().scrubUndoStack.length, 1);
});

test('undo restores at the end of an existing folder when saved index is out of range', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      {
        id: '20',
        title: 'Folder',
        children: [
          { id: '21', title: 'A', url: 'https://a.test/' },
          { id: '22', title: 'B', url: 'https://b.test/' },
          { id: '23', title: 'C', url: 'https://c.test/' },
        ],
      },
    ]),
  });
  await loadBackground(fake);
  await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['22'] });

  // Simulate later removals outside the extension: folder still exists but has fewer items.
  await fake.bookmarks.remove('21');
  await fake.bookmarks.remove('23');

  const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(undo.success, true);
  assert.equal(undo.restored, 1);
  const bookmarks = fake.__bookmarks();
  assert.equal(bookmarks.length, 1);
  assert.equal(bookmarks[0].url, 'https://b.test/');
  assert.equal(bookmarks[0].parentId, '20');
  assert.equal(bookmarks[0].index, 0);
  assert.equal(fake.__findFolderByTitle('Bookmark Scrub - Recuperados'), null);
});

test('undo restores at the end when folder has fewer items than saved index', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      {
        id: '20',
        title: 'Folder',
        children: [
          { id: '21', title: 'A', url: 'https://a.test/' },
          { id: '22', title: 'B', url: 'https://b.test/' },
          { id: '23', title: 'C', url: 'https://c.test/' },
          { id: '24', title: 'D', url: 'https://d.test/' },
        ],
      },
    ]),
  });
  await loadBackground(fake);
  await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['23'] });

  // Folder keeps two items; saved index was 2, now equals the end of the folder.
  await fake.bookmarks.remove('21');
  await fake.bookmarks.remove('22');

  const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(undo.success, true);
  const bookmarks = fake.__bookmarks();
  assert.deepEqual(bookmarks.map((b) => b.url), ['https://d.test/', 'https://c.test/']);
  assert.equal(bookmarks[1].parentId, '20');
  assert.equal(bookmarks[1].index, 1);
  assert.equal(fake.__findFolderByTitle('Bookmark Scrub - Recuperados'), null);
});

test('undo does not use the recovered folder when the original folder still exists', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      {
        id: '20',
        title: 'Folder',
        children: [
          { id: '21', title: 'A', url: 'https://a.test/' },
          { id: '22', title: 'B', url: 'https://b.test/' },
        ],
      },
    ]),
  });
  await loadBackground(fake);
  await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['22'] });

  const originalCreate = fake.bookmarks.create.bind(fake.bookmarks);
  fake.bookmarks.create = async (bookmark) => {
    if (bookmark.url === 'https://b.test/') throw new Error('create failed');
    return originalCreate(bookmark);
  };

  const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(undo.success, false);
  assert.equal(undo.restored, 0);
  assert.equal(fake.__findFolderByTitle('Bookmark Scrub - Recuperados'), null);
  assert.equal(fake.__bookmarks().some((b) => b.url === 'https://b.test/'), false);
  const stack = fake.__storageObject().scrubUndoStack;
  assert.equal(stack.length, 1);
  assert.equal(stack[0].items[0].url, 'https://b.test/');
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

test('deleteBookmarks returns deletedIds only for bookmarks actually removed', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://dup.test/' },
      { id: '11', title: 'B', url: 'https://dup.test/' },
      { id: '12', title: 'C', url: 'https://c.test/' },
    ]),
  });
  await loadBackground(fake);

  const response = await fake.__dispatchMessage({
    action: 'deleteBookmarks',
    ids: ['10', '11', '12', '999'],
  });
  assert.equal(response.success, true);
  assert.equal(response.deleted, 2);
  assert.deepEqual([...response.deletedIds].sort(), ['11', '12']);
  assert.ok(response.skipped.some((s) => s.id === '10' && s.reason === 'duplicate_group'));
  assert.ok(response.errors.some((e) => e.id === '999'));
  assert.deepEqual(fake.__bookmarks().map((b) => b.id), ['10']);
});

test('deleteBookmarks excludes ids whose removal failed from deletedIds', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
  });
  await loadBackground(fake);
  const originalRemove = fake.bookmarks.remove.bind(fake.bookmarks);
  fake.bookmarks.remove = async (id) => {
    if (id === '11') throw new Error('remove failed');
    return originalRemove(id);
  };

  const response = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['10', '11'] });
  assert.equal(response.success, true);
  assert.deepEqual(response.deletedIds, ['10']);
  assert.equal(response.deleted, 1);
  assert.ok(response.errors.some((e) => e.id === '11'));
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

test('all-dead duplicate group can be fully deleted with stored scan confirmation', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://dup.test/' },
      { id: '11', title: 'B', url: 'https://dup.test/' },
    ]),
    storage: {
      scrubScanResults: [
        { bookmarkId: '10', type: 'not_found' },
        { bookmarkId: '11', type: 'gone' },
      ],
      scrubScanMeta: { schemaVersion: SCAN_SCHEMA_VERSION, total: 2, checked: 2, completed: true },
    },
  });
  await loadBackground(fake);

  const response = await fake.__dispatchMessage({
    action: 'deleteDuplicates',
    groups: [{ keepId: null, removeIds: ['10', '11'] }],
  });
  assert.equal(response.success, true);
  assert.equal(response.deleted, 2);
  assert.deepEqual([...response.deletedIds].sort(), ['10', '11']);
  assert.equal(response.skipped.length, 0);
  assert.equal(fake.__bookmarks().length, 0);
});

test('duplicate protection keeps one copy unless stored results confirm all dead', async () => {
  const cases = [
    { name: 'no scan results', results: null },
    {
      name: 'one live copy',
      results: [
        { bookmarkId: '10', type: 'not_found' },
        { bookmarkId: '11', type: 'ok' },
      ],
    },
    {
      name: 'one unverified copy',
      results: [
        { bookmarkId: '10', type: 'not_found' },
        { bookmarkId: '11', type: 'unverified' },
      ],
    },
    {
      name: 'one copy missing from results',
      results: [{ bookmarkId: '10', type: 'not_found' }],
    },
  ];

  for (const testCase of cases) {
    const storage = testCase.results
      ? {
        scrubScanResults: testCase.results,
        scrubScanMeta: { schemaVersion: SCAN_SCHEMA_VERSION, total: 2, checked: 2, completed: true },
      }
      : {};
    const fake = createFakeChrome({
      tree: makeTree([
        { id: '10', title: 'A', url: 'https://dup.test/' },
        { id: '11', title: 'B', url: 'https://dup.test/' },
      ]),
      storage,
    });
    await loadBackground(fake);

    // The UI cannot override this with extra fields.
    const response = await fake.__dispatchMessage({
      action: 'deleteDuplicates',
      groups: [{ keepId: null, removeIds: ['10', '11'], allDead: true }],
    });
    assert.equal(response.deleted, 1, testCase.name);
    assert.ok(response.skipped.some((s) => s.reason === 'duplicate_group'), testCase.name);
    assert.equal(fake.__bookmarks().length, 1, testCase.name);
  }
});

test('deleting bookmarks updates stored results, meta and duplicate groups', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
      { id: '12', title: 'C', url: 'https://b.test/' },
    ]),
  });
  const fetchMock = async (url) => {
    if (url === 'https://a.test/') return mockResponse(404, url);
    return mockResponse(200, url);
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });
  await fake.__dispatchMessage({ action: 'startScan' });
  await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });

  const del = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['10'] });
  assert.equal(del.success, true);
  assert.deepEqual(del.deletedIds, ['10']);

  let stored = fake.__storageObject();
  assert.deepEqual(stored.scrubScanResults.map((r) => r.bookmarkId).sort(), ['11', '12']);
  assert.deepEqual(stored.scrubScanState.results.map((r) => r.bookmarkId).sort(), ['11', '12']);
  assert.equal(stored.scrubScanMeta.checked, 2);
  assert.equal(stored.scrubDuplicates.length, 1);
  assert.deepEqual(stored.scrubDuplicates[0].bookmarks.map((b) => b.id).sort(), ['11', '12']);
  let progress = await fake.__dispatchMessage({ action: 'getScanProgress' });
  assert.deepEqual(progress.results.map((r) => r.bookmarkId).sort(), ['11', '12']);

  const del2 = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['12'] });
  assert.deepEqual(del2.deletedIds, ['12']);
  stored = fake.__storageObject();
  assert.deepEqual(stored.scrubScanResults.map((r) => r.bookmarkId), ['11']);
  assert.deepEqual(stored.scrubDuplicates, []);
  const dupes = await fake.__dispatchMessage({ action: 'getDuplicates' });
  assert.deepEqual(dupes.duplicates, []);
});

test('undo maps restored bookmarks to previous results with new ids and persists across reopen', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
      { id: '12', title: 'C', url: 'https://b.test/' },
    ]),
  });
  const fetchMock = async (url) => {
    if (url === 'https://a.test/') return mockResponse(404, url);
    return mockResponse(200, url);
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });
  await fake.__dispatchMessage({ action: 'startScan' });
  await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });

  const del = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['10', '12'] });
  assert.deepEqual([...del.deletedIds].sort(), ['10', '12']);
  let progress = await fake.__dispatchMessage({ action: 'getScanProgress' });
  assert.deepEqual(progress.results.map((r) => r.bookmarkId), ['11']);
  assert.deepEqual(fake.__storageObject().scrubDuplicates, []);

  const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(undo.success, true);
  assert.equal(undo.restored, 2);
  assert.equal(undo.restoredItems.length, 2);
  const restoredDead = undo.restoredItems.find((item) => item.oldId === '10');
  assert.ok(restoredDead);
  assert.notEqual(restoredDead.newId, '10');
  assert.equal(restoredDead.result.type, 'not_found');
  assert.equal(restoredDead.result.bookmarkId, restoredDead.newId);

  const stored = fake.__storageObject();
  assert.equal(stored.scrubScanResults.length, 3);
  const storedDead = stored.scrubScanResults.find((r) => r.bookmarkId === restoredDead.newId);
  assert.ok(storedDead);
  assert.equal(storedDead.type, 'not_found');
  assert.equal(storedDead.title, 'A');
  assert.equal(storedDead.url, 'https://a.test/');
  assert.equal(stored.scrubScanState.results.length, 3);
  assert.equal(stored.scrubDuplicates.length, 1);
  assert.equal(stored.scrubDuplicates[0].count, 2);
  assert.ok(stored.scrubDuplicates[0].bookmarks.some((b) => b.id === '11'));
  assert.ok(stored.scrubDuplicates[0].bookmarks.some((b) => b.id !== '11' && b.id !== '10'));
  assert.equal(fake.__bookmarks().some((b) => b.id === '10'), false);

  // Fresh service worker simulates reopening the popup after a restart.
  await loadBackground(fake, { fetch: fetchMock, online: true });
  const reopenedProgress = await fake.__dispatchMessage({ action: 'getScanProgress' });
  assert.equal(reopenedProgress.completed, true);
  assert.equal(reopenedProgress.results.length, 3);
  const reopenedDead = reopenedProgress.results.find((r) => r.bookmarkId === restoredDead.newId);
  assert.equal(reopenedDead.type, 'not_found');
  const reopenedDupes = await fake.__dispatchMessage({ action: 'getDuplicates' });
  assert.equal(reopenedDupes.duplicates.length, 1);
  assert.equal(reopenedDupes.duplicates[0].count, 2);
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

test('scan does not report a redirect when only the fragment differs', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/page#section' },
    ]),
  });
  const fetchMock = async (url) => mockResponse(200, 'https://a.test/page');
  await loadBackground(fake, { fetch: fetchMock, online: true });
  await fake.__dispatchMessage({ action: 'startScan' });
  const progress = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  assert.equal(progress.results[0].type, 'ok');
});

test('old-version scan results are discarded on startup while undo history is kept', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
    storage: {
      scrubScanResults: [
        { bookmarkId: '10', type: 'not_found', url: 'https://a.test/' },
      ],
      scrubScanMeta: { total: 2, checked: 1, completed: true },
      scrubDuplicates: [
        { normalizedUrl: 'https://a.test/', count: 2, bookmarks: [{ id: '10' }, { id: '11' }] },
      ],
      scrubUndoStack: [
        {
          id: 'undo-old',
          timestamp: 1,
          items: [
            { id: '9', title: 'Old', url: 'https://old.test/', parentId: '1', index: 0 },
          ],
        },
      ],
    },
  });
  await loadBackground(fake);

  const progress = await fake.__dispatchMessage({ action: 'getScanProgress' });
  assert.equal(progress.completed, false);
  assert.equal(progress.status, 'idle');
  assert.deepEqual(progress.results, []);
  const dupes = await fake.__dispatchMessage({ action: 'getDuplicates' });
  assert.deepEqual(dupes.duplicates, []);
  const undo = await fake.__dispatchMessage({ action: 'getUndoStatus' });
  assert.equal(undo.canUndo, true);
  assert.equal(undo.count, 1);
  const stored = fake.__storageObject();
  assert.equal(stored.scrubScanResults, undefined);
  assert.equal(stored.scrubScanMeta, undefined);
  assert.equal(stored.scrubDuplicates, undefined);
  assert.equal(stored.scrubUndoStack.length, 1);
  assert.equal(stored.scrubUndoStack[0].items[0].url, 'https://old.test/');
});

test('old-version scan state is discarded without touching undo history', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
    storage: {
      scrubScanState: {
        status: 'completed',
        queue: [],
        nextIndex: 1,
        total: 1,
        checked: 1,
        results: [{ bookmarkId: '10', type: 'not_found' }],
        currentBatch: 1,
        scanId: 'old-scan',
      },
      scrubUndoStack: [
        { id: 'undo-1', timestamp: 1, items: [{ id: '9', title: 'Old', url: 'https://old.test/', parentId: '1', index: 0 }] },
      ],
    },
  });
  await loadBackground(fake);

  const progress = await fake.__dispatchMessage({ action: 'getScanProgress' });
  assert.equal(progress.status, 'idle');
  assert.deepEqual(progress.results, []);
  const stored = fake.__storageObject();
  assert.equal(stored.scrubScanState, undefined);
  assert.equal(stored.scrubUndoStack.length, 1);
});

test('current-version scan results are kept on startup', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
    storage: {
      scrubScanResults: [{ bookmarkId: '10', type: 'not_found', url: 'https://a.test/' }],
      scrubScanMeta: {
        schemaVersion: SCAN_SCHEMA_VERSION,
        total: 1,
        checked: 1,
        completed: true,
      },
      scrubDuplicates: [],
    },
  });
  await loadBackground(fake);

  const progress = await fake.__dispatchMessage({ action: 'getScanProgress' });
  assert.equal(progress.completed, true);
  assert.equal(progress.results.length, 1);
  assert.equal(progress.results[0].type, 'not_found');
});

test('HEAD 404 confirmed by GET 200 is OK, with credentials omit and body cancelled', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
  });
  const calls = [];
  const cancels = [];
  const fetchMock = async (url, options) => {
    calls.push({ url, method: options.method, credentials: options.credentials, redirect: options.redirect });
    if (options.method === 'HEAD') return mockResponse(404, url, cancels);
    return mockResponse(200, url, cancels);
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });

  const start = await fake.__dispatchMessage({ action: 'startScan' });
  assert.equal(start.success, true);
  const progress = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  assert.equal(progress.results.length, 1);
  assert.equal(progress.results[0].type, 'ok');
  assert.equal(progress.results[0].status, 200);
  assert.deepEqual(calls.map((c) => c.method), ['HEAD', 'GET']);
  assert.ok(calls.every((c) => c.credentials === 'omit'));
  assert.ok(calls.every((c) => c.redirect === 'follow'));
  assert.equal(cancels.length, 2);
});

test('HEAD 2xx does not issue a GET request', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
  });
  const calls = [];
  const fetchMock = async (url, options) => {
    calls.push(options.method);
    return mockResponse(200, url);
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });

  await fake.__dispatchMessage({ action: 'startScan' });
  const progress = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  assert.equal(progress.results[0].type, 'ok');
  assert.deepEqual(calls, ['HEAD']);
});

test('404/410 confirmed by GET are dead; 401/403/405/429/5xx are unverified', async () => {
  const cases = [
    { head: 404, get: 404, expectedType: 'not_found', dead: true },
    { head: 404, get: 410, expectedType: 'gone', dead: true },
    { head: 404, get: 403, expectedType: 'unverified', dead: false },
    { head: 405, get: 405, expectedType: 'unverified', dead: false },
    { head: 401, get: 401, expectedType: 'unverified', dead: false },
    { head: 429, get: 429, expectedType: 'unverified', dead: false },
    { head: 503, get: 503, expectedType: 'unverified', dead: false },
  ];

  for (const testCase of cases) {
    const fake = createFakeChrome({
      tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
    });
    const fetchMock = async (url, options) => mockResponse(
      options.method === 'HEAD' ? testCase.head : testCase.get,
      url
    );
    await loadBackground(fake, { fetch: fetchMock, online: true });
    await fake.__dispatchMessage({ action: 'startScan' });
    const progress = await waitFor(async () => {
      const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
      return p.completed ? p : null;
    });
    const result = progress.results[0];
    assert.equal(result.type, testCase.expectedType, `head ${testCase.head} get ${testCase.get}`);
    if (testCase.dead) {
      assert.equal(result.severity, 3);
    } else {
      assert.match(result.label, /^No se pudo comprobar/);
      assert.notEqual(result.severity, 3);
    }
  }
});

test('generic network error after HEAD is unverified and never mentions DNS/SSL/refused', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
  });
  const fetchMock = async (url, options) => {
    if (options.method === 'HEAD') return mockResponse(404, url);
    throw new TypeError('Failed to fetch');
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });
  await fake.__dispatchMessage({ action: 'startScan' });
  const progress = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  const result = progress.results[0];
  assert.equal(result.type, 'unverified');
  assert.equal(result.label, 'No se pudo comprobar (error de red)');
  assert.doesNotMatch(result.label, /DNS|SSL|rechazada|resuelve/i);
});

test('invalid URL is classified as dead', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'Bad', url: 'not a valid url' }]),
  });
  const fetchMock = async () => {
    throw new Error('fetch should not be called for an invalid URL');
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });
  await fake.__dispatchMessage({ action: 'startScan' });
  const progress = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  assert.equal(progress.results[0].type, 'invalid_url');
  assert.equal(progress.results[0].severity, 3);
});

test('offline pauses the scan without marking links as failed', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
  });
  let fetchCalls = 0;
  const fetchMock = async () => {
    fetchCalls++;
    throw new Error('should not fetch while offline');
  };
  await loadBackground(fake, { fetch: fetchMock, online: false });

  const start = await fake.__dispatchMessage({ action: 'startScan' });
  assert.equal(start.success, true);
  const progress = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.paused ? p : null;
  });
  assert.equal(progress.running, false);
  assert.equal(progress.results.length, 0);
  assert.equal(progress.checked, 0);
  assert.equal(fetchCalls, 0);
});

test('going offline mid-request pauses the scan instead of recording a failure', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
  });
  const fetchMock = async () => {
    setOnline(false);
    throw new TypeError('Failed to fetch');
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });

  await fake.__dispatchMessage({ action: 'startScan' });
  const progress = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.paused ? p : null;
  });
  assert.equal(progress.results.length, 0);
  assert.equal(progress.checked, 0);
});

test('duplicate detection during scan keeps fragments distinct and marks possible duplicates', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://example.com/page#one' },
      { id: '11', title: 'B', url: 'https://example.com/page#two' },
      { id: '12', title: 'C', url: 'http://www.example.com/other/' },
      { id: '13', title: 'D', url: 'https://example.com/other' },
    ]),
  });
  const fetchMock = async (url) => mockResponse(200, url);
  await loadBackground(fake, { fetch: fetchMock, online: true });
  await fake.__dispatchMessage({ action: 'startScan' });
  await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  const dupes = await fake.__dispatchMessage({ action: 'getDuplicates' });
  assert.equal(dupes.success, true);
  assert.equal(dupes.duplicates.length, 1);
  assert.equal(dupes.duplicates[0].kind, 'possible');
  assert.deepEqual(dupes.duplicates[0].bookmarks.map((b) => b.id), ['12', '13']);
});

test('offline pause persists state and resumes via alarm when online', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
  });
  const fetchMock = async (url) => mockResponse(200, url);
  await loadBackground(fake, { fetch: fetchMock, online: false });

  await fake.__dispatchMessage({ action: 'startScan' });
  await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.paused ? p : null;
  });

  const saved = fake.__storageObject().scrubScanState;
  assert.equal(saved.status, 'paused');
  assert.equal(saved.queue.length, 1);
  assert.equal(saved.nextIndex, 0);
  assert.deepEqual(saved.results, []);
  assert.ok(fake.__state.alarms.has('scrubScanResume'));

  setOnline(true);
  await fake.__triggerAlarm();
  const done = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  assert.equal(done.results.length, 1);
  assert.equal(done.results[0].type, 'ok');
  assert.equal(fake.__state.alarms.has('scrubScanResume'), false);
});

test('scan resumes after a service worker restart using saved state and alarm', async () => {
  const queue = [
    { id: '10', parentId: '1', title: 'A', url: 'https://a.test/', path: ['Bookmarks bar', 'A'] },
    { id: '11', parentId: '1', title: 'B', url: 'https://b.test/', path: ['Bookmarks bar', 'B'] },
  ];
  const savedState = {
    schemaVersion: SCAN_SCHEMA_VERSION,
    status: 'running',
    queue,
    nextIndex: 1,
    total: 2,
    checked: 1,
    results: [{
      url: 'https://a.test/',
      status: 200,
      type: 'ok',
      label: 'OK',
      severity: 0,
      icon: '✅',
      bookmarkId: '10',
      title: 'A',
      path: ['Bookmarks bar', 'A'],
    }],
    currentBatch: 1,
    scanId: 'scan-before-restart',
  };
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
    storage: { scrubScanState: savedState },
  });
  const fetched = [];
  const fetchMock = async (url) => {
    fetched.push(url);
    return mockResponse(200, url);
  };

  // Fresh module = fresh service worker; storage keeps the previous progress.
  await loadBackground(fake, { fetch: fetchMock, online: true });
  await fake.__triggerAlarm();

  const done = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  assert.deepEqual(fetched, ['https://b.test/']);
  assert.deepEqual(done.results.map((r) => r.bookmarkId), ['10', '11']);
  const persisted = fake.__storageObject().scrubScanState;
  assert.equal(persisted.status, 'completed');
  assert.equal(persisted.nextIndex, 2);
  assert.equal(persisted.results.length, 2);
});

test('start and resume are safe against duplicate runs', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
  });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let fetchCount = 0;
  const fetchMock = async (url) => {
    fetchCount++;
    await gate;
    return mockResponse(200, url);
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });

  const first = await fake.__dispatchMessage({ action: 'startScan' });
  assert.equal(first.success, true);
  const second = await fake.__dispatchMessage({ action: 'startScan' });
  assert.equal(second.success, false);
  const resumed = await fake.__dispatchMessage({ action: 'resumeScan' });
  assert.equal(resumed.success, true);
  assert.equal(resumed.alreadyRunning, true);

  release();
  await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  assert.equal(fetchCount, 1);
});

test('duplicate alarm resumes do not start two scan loops', async () => {
  const queue = [
    { id: '10', parentId: '1', title: 'A', url: 'https://a.test/', path: ['Bookmarks bar', 'A'] },
  ];
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
    storage: {
      scrubScanState: {
        schemaVersion: SCAN_SCHEMA_VERSION,
        status: 'paused',
        queue,
        nextIndex: 0,
        total: 1,
        checked: 0,
        results: [],
        currentBatch: 0,
        scanId: 'scan-paused',
      },
    },
  });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let fetchCount = 0;
  const fetchMock = async (url) => {
    fetchCount++;
    await gate;
    return mockResponse(200, url);
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });

  const firstAlarm = fake.__triggerAlarm();
  const secondAlarm = fake.__triggerAlarm();
  await waitFor(() => (fetchCount > 0 ? true : null));
  release();
  await Promise.all([firstAlarm, secondAlarm]);
  await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  assert.equal(fetchCount, 1);
});

test('bookmarks deleted during the scan are ignored in results', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
  });
  const fetchMock = async (url) => {
    if (url === 'https://a.test/') {
      await fake.bookmarks.remove('11');
    }
    return mockResponse(200, url);
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });
  await fake.__dispatchMessage({ action: 'startScan' });

  const done = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  assert.equal(done.results.length, 1);
  assert.equal(done.results[0].bookmarkId, '10');
});

test('exact reproduction: undo and delete during a new scan are rejected and results stay consistent', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'Dead', url: 'https://dead.test/' },
      { id: '11', title: 'Live 1', url: 'https://live1.test/' },
      { id: '12', title: 'Live 2', url: 'https://live2.test/' },
      { id: '13', title: 'Live 3', url: 'https://live3.test/' },
    ]),
  });
  let gate = null;
  let release = null;
  const fetchMock = async (url) => {
    if (url === 'https://dead.test/') return mockResponse(404, url);
    if (gate) await gate;
    return mockResponse(200, url);
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });
  await fake.__dispatchMessage({ action: 'startScan' });
  await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });

  const firstDelete = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['10'] });
  assert.equal(firstDelete.success, true);
  assert.equal(fake.__storageObject().scrubUndoStack.length, 1);

  gate = new Promise((resolve) => { release = resolve; });
  const secondStart = await fake.__dispatchMessage({ action: 'startScan' });
  assert.equal(secondStart.success, true);
  await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.running ? p : null;
  });

  const cleared = fake.__storageObject();
  assert.deepEqual(cleared.scrubScanResults || [], []);
  assert.deepEqual(cleared.scrubDuplicates || [], []);
  assert.equal(cleared.scrubScanMeta?.completed, false);

  const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(undo.success, false);
  assert.match(undo.error, /No se puede deshacer.*escaneo/i);

  const deleteDuringScan = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['11'] });
  assert.equal(deleteDuringScan.success, false);
  assert.match(deleteDuringScan.error, /No se puede eliminar.*escaneo/i);

  assert.equal(fake.__bookmarks().some((b) => b.id === '10'), false);
  assert.equal(fake.__bookmarks().some((b) => b.id === '11'), true);
  assert.equal(fake.__storageObject().scrubUndoStack.length, 1);

  release();
  const done = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  assert.equal(done.total, 3);
  assert.equal(done.checked, 3);
  assert.equal(done.results.length, 3);
  assert.equal(new Set(done.results.map((r) => r.bookmarkId)).size, 3);
  assert.deepEqual(done.results.map((r) => r.bookmarkId).sort(), ['11', '12', '13']);
  assert.ok(done.results.every((r) => r.type === 'ok'));
});

test('undo is rejected while a paused scan exists', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
  });
  const fetchMock = async (url) => mockResponse(200, url);
  await loadBackground(fake, { fetch: fetchMock, online: true });
  await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['11'] });

  setOnline(false);
  await fake.__dispatchMessage({ action: 'startScan' });
  await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.paused ? p : null;
  });

  const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(undo.success, false);
  assert.match(undo.error, /No se puede deshacer.*escaneo/i);
  const del = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['10'] });
  assert.equal(del.success, false);
  assert.match(del.error, /No se puede eliminar.*escaneo/i);
  assert.equal(fake.__storageObject().scrubUndoStack.length, 1);
});

test('delete and undo work after cancelling a running scan', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
  });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetchMock = async (url) => {
    await gate;
    return mockResponse(200, url);
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });
  await fake.__dispatchMessage({ action: 'startScan' });
  await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.running ? p : null;
  });

  const cancel = await fake.__dispatchMessage({ action: 'cancelScan' });
  assert.equal(cancel.success, true);
  release();

  const del = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['10'] });
  assert.equal(del.success, true);
  assert.deepEqual(del.deletedIds, ['10']);
  assert.equal(fake.__bookmarks().some((b) => b.id === '10'), false);

  const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(undo.success, true);
  assert.equal(undo.restored, 1);
  assert.equal(fake.__bookmarks().some((b) => b.url === 'https://a.test/'), true);
});

test('starting a scan waits for a deletion in progress to finish', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
  });
  let fetchCount = 0;
  const fetchMock = async (url) => {
    fetchCount++;
    return mockResponse(200, url);
  };
  await loadBackground(fake, { fetch: fetchMock, online: true });

  const originalRemove = fake.bookmarks.remove.bind(fake.bookmarks);
  let removeStarted = false;
  let releaseRemove;
  const removeGate = new Promise((resolve) => { releaseRemove = resolve; });
  fake.bookmarks.remove = async (id) => {
    removeStarted = true;
    await removeGate;
    return originalRemove(id);
  };

  const deletePromise = fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['11'] });
  await waitFor(() => (removeStarted ? true : null));
  let scanResolved = false;
  const scanPromise = fake.__dispatchMessage({ action: 'startScan' }).then((response) => {
    scanResolved = true;
    return response;
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(scanResolved, false);
  assert.equal(fetchCount, 0);

  releaseRemove();
  const [del, scan] = await Promise.all([deletePromise, scanPromise]);
  assert.equal(del.success, true);
  assert.equal(scan.success, true);
  const done = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  assert.deepEqual(done.results.map((r) => r.bookmarkId), ['10']);
});

test('stored scan results never keep more than one result per bookmark ID', async () => {
  const duplicateResults = [
    { bookmarkId: '10', url: 'https://a.test/', type: 'not_found', severity: 3 },
    { bookmarkId: '10', url: 'https://a.test/', type: 'ok', severity: 0 },
    { bookmarkId: '11', url: 'https://b.test/', type: 'ok', severity: 0 },
  ];
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
    storage: {
      scrubScanState: {
        schemaVersion: SCAN_SCHEMA_VERSION,
        status: 'completed',
        queue: [],
        nextIndex: 2,
        total: 2,
        checked: 3,
        results: duplicateResults,
        currentBatch: 1,
        scanId: 'dup-results',
      },
      scrubScanResults: duplicateResults,
      scrubScanMeta: {
        schemaVersion: SCAN_SCHEMA_VERSION,
        total: 2,
        checked: 3,
        completed: true,
      },
      scrubDuplicates: [],
    },
  });
  await loadBackground(fake);

  const progress = await fake.__dispatchMessage({ action: 'getScanProgress' });
  assert.equal(progress.results.length, 2);
  assert.deepEqual(progress.results.map((r) => r.bookmarkId).sort(), ['10', '11']);
  assert.equal(progress.checked, 2);

  const stored = fake.__storageObject();
  assert.equal(stored.scrubScanResults.length, 2);
  assert.equal(new Set(stored.scrubScanResults.map((r) => r.bookmarkId)).size, 2);
  assert.equal(stored.scrubScanState.results.length, 2);
  assert.equal(stored.scrubScanState.checked, 2);
});

test('queue, progress and results are persisted after each batch', async () => {
  const children = [];
  for (let i = 0; i < 9; i++) {
    children.push({ id: String(10 + i), title: `B${i}`, url: `https://b${i}.test/` });
  }
  const fake = createFakeChrome({ tree: makeTree(children) });
  const fetchMock = async (url) => mockResponse(200, url);
  await loadBackground(fake, { fetch: fetchMock, online: true });

  await fake.__dispatchMessage({ action: 'startScan' });
  const midState = await waitFor(async () => {
    const saved = fake.__storageObject().scrubScanState;
    return saved && saved.nextIndex === 8 && saved.status === 'running' ? saved : null;
  }, 3000);
  assert.equal(midState.queue.length, 9);
  assert.equal(midState.results.length, 8);
  assert.equal(midState.checked, 8);

  const done = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  }, 3000);
  assert.equal(done.results.length, 9);
  const finalState = fake.__storageObject().scrubScanState;
  assert.equal(finalState.status, 'completed');
  assert.equal(finalState.nextIndex, 9);
  assert.equal(finalState.results.length, 9);
});
