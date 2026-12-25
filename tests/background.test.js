import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeChrome } from './fake-chrome.js';
import { loadBackground } from './helpers.js';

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
