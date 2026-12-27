import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createFakeChrome } from './fake-chrome.js';
import { loadBackground, setOnline } from './helpers.js';

function makeTree(children) {
  return [
    {
      id: '0',
      title: '',
      children: [
        { id: '1', title: 'Bookmarks bar', children },
        { id: '2', title: 'Other bookmarks', children: [] },
      ],
    },
  ];
}

function mockResponse(status, url) {
  return {
    status,
    url,
    body: { cancel: async () => {} },
  };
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

test('manifest requests site access only as optional host permissions', async () => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.host_permissions, undefined);
  assert.deepEqual(manifest.optional_host_permissions, ['http://*/*', 'https://*/*']);
  for (const permission of ['bookmarks', 'storage', 'alarms']) {
    assert.ok(manifest.permissions.includes(permission));
  }
});

test('both pages explain the permission and offer Allow and scan / Not now', async () => {
  const en = JSON.parse(await readFile(new URL('../_locales/en/messages.json', import.meta.url), 'utf8'));
  const es = JSON.parse(await readFile(new URL('../_locales/es/messages.json', import.meta.url), 'utf8'));
  assert.match(en.permissionText.message, /without cookies/i);
  assert.match(en.permissionText.message, /any server of ours/i);
  assert.match(es.permissionText.message, /sin cookies/i);
  assert.match(es.permissionText.message, /ningún servidor nuestro/i);
  assert.equal(en.allowAndScan.message, 'Allow and scan');
  assert.equal(es.allowAndScan.message, 'Permitir y escanear');
  assert.equal(en.notNow.message, 'Not now');
  assert.equal(es.notNow.message, 'Ahora no');

  for (const file of ['popup.html', 'full.html']) {
    const html = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(html, /id="permission-panel"/);
    assert.match(html, /id="btnAllowScan"[^>]*data-i18n="allowAndScan"/);
    assert.match(html, /id="btnPermissionNotNow"[^>]*data-i18n="notNow"/);
    assert.match(html, /data-i18n="permissionText"/);
  }
});

test('permissions.request runs directly in the click handler, never in the service worker or after await', async () => {
  const source = await readFile(new URL('../popup.js', import.meta.url), 'utf8');
  const start = source.indexOf('function allowAndScan()');
  assert.ok(start >= 0);
  const end = source.indexOf('function notNowPermission()', start);
  const block = source.slice(start, end);
  const requestIndex = block.indexOf('chrome.permissions.request(');
  assert.ok(requestIndex >= 0);
  assert.doesNotMatch(block.slice(0, requestIndex), /\bawait\b/, 'allowAndScan must not await before permissions.request');
  assert.ok(block.indexOf('addEventListener') === -1);
  assert.match(source, /btnAllowScan\.addEventListener\('click', allowAndScan\)/);
  const background = await readFile(new URL('../background.js', import.meta.url), 'utf8');
  assert.doesNotMatch(background, /chrome\.permissions\.request/);
  assert.match(background, /chrome\.permissions\.onAdded\.addListener/);
  assert.match(background, /PENDING_SCAN_TTL_MS\s*=\s*2\s*\*\s*60\s*\*\s*1000/);
});

test('missing permission blocks startScan without fetching or touching results', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
    grantedOrigins: [],
  });
  let fetchCalls = 0;
  await loadBackground(fake, {
    fetch: async () => {
      fetchCalls++;
      throw new Error('fetch must not run without permission');
    },
    online: true,
  });
  const response = await fake.__dispatchMessage({ action: 'startScan' });
  assert.equal(response.success, false);
  assert.equal(response.permissionRequired, true);
  assert.equal(fetchCalls, 0);
  const progress = await fake.__dispatchMessage({ action: 'getScanProgress' });
  assert.equal(progress.status, 'idle');
  assert.equal(progress.results.length, 0);
});

test('pending scan flag expires after two minutes and only starts once', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
    grantedOrigins: [],
  });
  let fetchCalls = 0;
  await loadBackground(fake, {
    fetch: async (url) => {
      fetchCalls++;
      return mockResponse(200, url);
    },
    online: true,
  });

  const before = Date.now();
  const pending = await fake.__dispatchMessage({ action: 'requestScanPermission' });
  const after = Date.now();
  assert.equal(pending.success, true);
  const stored = fake.__storageObject().scrubPendingScanRequest;
  assert.ok(stored.expiresAt - stored.requestedAt === 2 * 60 * 1000);
  assert.ok(stored.expiresAt >= before + 2 * 60 * 1000);
  assert.ok(stored.expiresAt <= after + 2 * 60 * 1000);

  fake.__grantPermissions();
  await fake.__triggerPermissionsAdded();
  await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  assert.equal(fetchCalls, 1);
  assert.equal(fake.__storageObject().scrubPendingScanRequest, undefined);

  await fake.__triggerPermissionsAdded();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fetchCalls, 1);
});

test('expired pending scan flag is ignored after permission is granted', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
    grantedOrigins: [],
    storage: {
      scrubPendingScanRequest: {
        requestedAt: Date.now() - 200000,
        expiresAt: Date.now() - 1000,
      },
    },
  });
  let fetchCalls = 0;
  await loadBackground(fake, {
    fetch: async (url) => {
      fetchCalls++;
      return mockResponse(200, url);
    },
    online: true,
  });
  fake.__grantPermissions();
  await fake.__triggerPermissionsAdded();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fetchCalls, 0);
  const progress = await fake.__dispatchMessage({ action: 'getScanProgress' });
  assert.equal(progress.status, 'idle');
  assert.equal(fake.__storageObject().scrubPendingScanRequest, undefined);
});

test('two permission-added events with one pending request start only one scan', async () => {
  const fake = createFakeChrome({
    tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
    grantedOrigins: [],
  });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let fetchCalls = 0;
  await loadBackground(fake, {
    fetch: async (url) => {
      fetchCalls++;
      await gate;
      return mockResponse(200, url);
    },
    online: true,
  });
  await fake.__dispatchMessage({ action: 'requestScanPermission' });
  fake.__grantPermissions();
  const first = fake.__triggerPermissionsAdded();
  const second = fake.__triggerPermissionsAdded();
  await waitFor(() => (fetchCalls > 0 ? true : null));
  release();
  await Promise.all([first, second]);
  await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  });
  assert.equal(fetchCalls, 1);
});

test('removing permission during a scan pauses it, keeps results, and never marks links dead', async () => {
  const children = [];
  for (let i = 0; i < 9; i++) {
    children.push({ id: String(10 + i), title: `B${i}`, url: `https://b${i}.test/` });
  }
  const fake = createFakeChrome({ tree: makeTree(children) });
  let fetchCalls = 0;
  await loadBackground(fake, {
    fetch: async (url) => {
      fetchCalls++;
      return mockResponse(200, url);
    },
    online: true,
  });

  await fake.__dispatchMessage({ action: 'startScan' });
  await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.checked === 8 ? p : null;
  }, 3000);

  fake.__revokePermissions();
  await fake.__triggerPermissionsRemoved();

  const paused = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.paused ? p : null;
  });
  assert.equal(paused.pausedReason, 'permission');
  assert.equal(paused.results.length, 8);
  assert.ok(paused.results.every((r) => r.type === 'ok'));
  assert.equal(fetchCalls, 8);
  assert.equal(fake.__state.alarms.has('scrubScanResume'), false);

  const saved = fake.__storageObject().scrubScanState;
  assert.equal(saved.status, 'paused');
  assert.equal(saved.pausedReason, 'permission');
  assert.equal(saved.results.length, 8);

  const resume = await fake.__dispatchMessage({ action: 'resumeScan' });
  assert.equal(resume.success, true);
  assert.equal(resume.paused, true);
  assert.equal(resume.permissionRequired, true);
  assert.equal(fetchCalls, 8);

  fake.__grantPermissions();
  await fake.__triggerPermissionsAdded();
  const done = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.completed ? p : null;
  }, 3000);
  assert.equal(done.results.length, 9);
  assert.equal(fetchCalls, 9);
});

test('permission removed mid-request discards the batch instead of recording dead links', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://a.test/' },
      { id: '11', title: 'B', url: 'https://b.test/' },
    ]),
  });
  await loadBackground(fake, {
    fetch: async (url) => {
      fake.__revokePermissions();
      return mockResponse(404, url);
    },
    online: true,
  });

  await fake.__dispatchMessage({ action: 'startScan' });
  const paused = await waitFor(async () => {
    const p = await fake.__dispatchMessage({ action: 'getScanProgress' });
    return p.paused ? p : null;
  });
  assert.equal(paused.pausedReason, 'permission');
  assert.equal(paused.results.length, 0);
  assert.equal(paused.checked, 0);
});

test('duplicates, export and undo keep working without site permission', async () => {
  const fake = createFakeChrome({
    tree: makeTree([
      { id: '10', title: 'A', url: 'https://dup.test/' },
      { id: '11', title: 'B', url: 'https://dup.test/' },
      { id: '12', title: 'C', url: 'https://c.test/' },
    ]),
    grantedOrigins: [],
  });
  await loadBackground(fake, { online: true });

  const exported = await fake.__dispatchMessage({ action: 'exportBackup' });
  assert.equal(exported.success, true);
  assert.match(exported.html, /https:\/\/dup\.test\//);

  const deleted = await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['12'] });
  assert.equal(deleted.success, true);
  assert.equal(deleted.deleted, 1);

  const undone = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(undone.success, true);
  assert.equal(undone.restored, 1);
  assert.ok(fake.__bookmarks().some((b) => b.url === 'https://c.test/'));

  const dupes = await fake.__dispatchMessage({ action: 'deleteDuplicates', groups: [] });
  assert.equal(dupes.success, true);
});

test('refusing permission keeps a persistent note explaining how to allow it later', async () => {
  const source = await readFile(new URL('../popup.js', import.meta.url), 'utf8');
  assert.match(source, /function notNowPermission\(\)/);
  assert.match(source, /dom\.permissionNote\.textContent = t\('permissionNote'\)/);
  assert.match(source, /function showPermissionPanel\(\)/);
  assert.match(source, /requestScan[\s\S]*showPermissionPanel/);
  assert.match(source, /permissionStatus/);
  const en = JSON.parse(await readFile(new URL('../_locales/en/messages.json', import.meta.url), 'utf8'));
  const es = JSON.parse(await readFile(new URL('../_locales/es/messages.json', import.meta.url), 'utf8'));
  assert.match(en.permissionNote.message, /Scan all[^]*chrome:\/\/extensions/);
  assert.match(es.permissionNote.message, /Escanear todo[^]*chrome:\/\/extensions/);
});
