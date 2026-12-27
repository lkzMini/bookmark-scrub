import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createFakeChrome } from './fake-chrome.js';
import { loadBackground } from './helpers.js';
import {
  flattenBookmarks,
  classifyStatus,
  findDuplicates,
  resultLabel,
  formatDeleteResult,
  formatUndoResult,
  buildBookmarkBackupHtml,
} from '../lib/logic.js';
import {
  applyI18n,
  formatNumber,
  formatDateTime,
} from '../lib/i18n.js';

const readJson = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));

function useLocale(locale) {
  globalThis.chrome = createFakeChrome({ locale });
}

function makeTree(children, rootChildren = []) {
  return [
    {
      id: '0',
      title: '',
      children: [
        { id: '1', title: 'Bookmarks bar', children },
        ...rootChildren,
        { id: '2', title: 'Other bookmarks', children: [] },
      ],
    },
  ];
}

test('manifest declares English as default and localizes its visible metadata', async () => {
  const manifest = await readJson('../manifest.json');
  const en = await readJson('../_locales/en/messages.json');
  const es = await readJson('../_locales/es/messages.json');

  assert.equal(manifest.default_locale, 'en');
  assert.match(manifest.name, /^__MSG_[A-Za-z0-9_]+__$/);
  assert.match(manifest.description, /^__MSG_[A-Za-z0-9_]+__$/);
  assert.match(manifest.action.default_title, /^__MSG_[A-Za-z0-9_]+__$/);

  for (const value of [manifest.name, manifest.description, manifest.action.default_title]) {
    const key = value.slice('__MSG_'.length, -'__'.length);
    assert.ok(en[key]?.message, `missing English key ${key}`);
    assert.ok(es[key]?.message, `missing Spanish key ${key}`);
  }
});

test('English and Spanish catalogs have the same keys, placeholders and message tokens', async () => {
  const en = await readJson('../_locales/en/messages.json');
  const es = await readJson('../_locales/es/messages.json');
  assert.deepEqual(Object.keys(en).sort(), Object.keys(es).sort());

  for (const key of Object.keys(en)) {
    for (const [locale, catalog] of [['en', en], ['es', es]]) {
      const entry = catalog[key];
      assert.equal(typeof entry.message, 'string', `${locale}.${key}`);
      assert.ok(entry.message.trim().length > 0, `${locale}.${key} is empty`);
      const placeholders = entry.placeholders || {};
      const tokenNames = [...entry.message.matchAll(/\$([A-Za-z0-9_]+)\$/g)]
        .map((match) => match[1].toLowerCase())
        .sort();
      const placeholderNames = Object.keys(placeholders).map((name) => name.toLowerCase()).sort();
      assert.deepEqual(tokenNames, placeholderNames, `${locale}.${key} placeholders`);
      for (const [name, definition] of Object.entries(placeholders)) {
        assert.match(definition.content, /^\$\d+$/, `${locale}.${key}.${name}`);
      }
    }
    assert.deepEqual(en[key].placeholders || {}, es[key].placeholders || {}, `${key} placeholder keys`);
  }
});

test('every catalog key is used and no used key is missing', async () => {
  const en = await readJson('../_locales/en/messages.json');
  const es = await readJson('../_locales/es/messages.json');
  const manifest = await readJson('../manifest.json');
  const used = new Set();

  for (const file of ['popup.html', 'full.html']) {
    const html = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const match of html.matchAll(/data-i18n(?:-title|-aria-label)?="([A-Za-z0-9_]+)"/g)) {
      used.add(match[1]);
    }
  }
  for (const file of ['popup.js', 'background.js', 'lib/logic.js', 'lib/i18n.js']) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const match of source.matchAll(/\b(?:t|translate)\(\s*['"]([A-Za-z0-9_]+)['"]/g)) {
      used.add(match[1]);
    }
    for (const match of source.matchAll(/labelKey:\s*['"]([A-Za-z0-9_]+)['"]/g)) {
      used.add(match[1]);
    }
  }
  for (const match of JSON.stringify(manifest).matchAll(/__MSG_([A-Za-z0-9_]+)__/g)) {
    used.add(match[1]);
  }

  const enKeys = new Set(Object.keys(en));
  const esKeys = new Set(Object.keys(es));
  assert.deepEqual([...used].filter((key) => !enKeys.has(key)), []);
  assert.deepEqual([...used].filter((key) => !esKeys.has(key)), []);
  assert.deepEqual([...enKeys].filter((key) => !used.has(key)), []);
  assert.deepEqual([...esKeys].filter((key) => !used.has(key)), []);
});

test('pages have no hardcoded visible text or literal title/aria labels', async () => {
  for (const file of ['popup.html', 'full.html']) {
    let html = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    html = html.replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '');
    const textNodes = [...html.matchAll(/>([^<]+)</g)].map((match) => match[1].trim()).filter(Boolean);
    for (const text of textNodes) {
      assert.doesNotMatch(text, /\p{L}/u, `${file} has hardcoded visible text: ${text}`);
    }
    const literalTitle = [...html.matchAll(/(?:^|\s)title="([^"]*)"/g)]
      .map((match) => match[1])
      .filter((value) => /\p{L}/u.test(value));
    assert.deepEqual(literalTitle, [], `${file} has a literal title attribute`);
    const literalAria = [...html.matchAll(/(?:^|\s)aria-label="([^"]*)"/g)]
      .map((match) => match[1])
      .filter((value) => /\p{L}/u.test(value));
    assert.deepEqual(literalAria, [], `${file} has a literal aria-label attribute`);
  }
});

test('popup visible messages are produced through the i18n helper', async () => {
  const source = await readFile(new URL('../popup.js', import.meta.url), 'utf8');
  assert.match(source, /import \{ t, formatNumber, applyI18n \} from '\.\/lib\/i18n\.js';/);
  assert.match(source, /applyI18n\(\);/);
  assert.doesNotMatch(source, /textContent\s*=\s*['"]/);
  assert.doesNotMatch(source, /showToast\(\s*['"`]/);
  assert.doesNotMatch(source, /setAttribute\(\s*['"]aria-label['"]\s*,\s*['"`]/);
  assert.doesNotMatch(source, /[áéíóúñÁÉÍÓÚÑ¿¡]/);
});

test('applyI18n sets page language, text, titles and aria labels', () => {
  useLocale('es');
  const text = { dataset: { i18n: 'scanAll' }, textContent: '' };
  const title = {
    dataset: { i18nTitle: 'undoTitle' },
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
  };
  const aria = {
    dataset: { i18nAriaLabel: 'openFullPageTitle' },
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
  };
  const documentElement = { lang: '' };
  const root = {
    ownerDocument: { documentElement },
    querySelectorAll(selector) {
      if (selector === '[data-i18n]') return [text];
      if (selector === '[data-i18n-title]') return [title];
      if (selector === '[data-i18n-aria-label]') return [aria];
      return [];
    },
  };

  applyI18n(root);
  assert.equal(documentElement.lang, 'es');
  assert.equal(text.textContent, 'Escanear todo');
  assert.equal(title.attributes.title, 'Restaurar la última eliminación');
  assert.equal(aria.attributes['aria-label'], 'Abrir en pestaña completa');
});

test('visible results, confirmations, counts and backup file are localized in both languages', () => {
  useLocale('en');
  assert.equal(flattenBookmarks([{ id: '1', title: '', url: 'https://a.test/' }])[0].title, '(untitled)');
  assert.equal(resultLabel(classifyStatus(404, 'https://a.test/', 'https://a.test/')), 'Not found (404)');
  assert.equal(resultLabel(classifyStatus(500, 'https://a.test/', 'https://a.test/')), 'Could not check (500)');
  const enGroups = findDuplicates([
    { id: '1', title: 'A', url: 'https://a.test/' },
    { id: '2', title: 'B', url: 'https://a.test/' },
  ]);
  assert.equal(resultLabel(enGroups[0]), 'Exact duplicate');
  assert.equal(formatDeleteResult({ success: true, deleted: 1, deletedIds: ['1'] }).message, '🧹 1 bookmark deleted.');
  assert.equal(formatUndoResult({ success: true, restored: 2, failed: 0 }).message, '↩️ 2 bookmarks restored.');
  const enHtml = buildBookmarkBackupHtml([{ id: '0', title: '', children: [] }]);
  assert.match(enHtml, /<TITLE>Bookmarks<\/TITLE>/);
  assert.match(enHtml, /<H1>Bookmarks<\/H1>/);
  assert.match(enHtml, /This is an automatically generated file/);
  assert.match(enHtml, /<!-- Generated: /);

  useLocale('es');
  assert.equal(flattenBookmarks([{ id: '1', title: '', url: 'https://a.test/' }])[0].title, '(sin título)');
  assert.equal(resultLabel(classifyStatus(404, 'https://a.test/', 'https://a.test/')), 'No existe (404)');
  assert.equal(resultLabel(classifyStatus(500, 'https://a.test/', 'https://a.test/')), 'No se pudo comprobar (500)');
  const esGroups = findDuplicates([
    { id: '1', title: 'A', url: 'http://a.test/' },
    { id: '2', title: 'B', url: 'https://a.test/' },
  ]);
  assert.equal(resultLabel(esGroups[0]), 'Posible duplicado');
  assert.equal(formatDeleteResult({ success: true, deleted: 1, deletedIds: ['1'] }).message, '🧹 1 marcador eliminado.');
  assert.equal(formatUndoResult({ success: true, restored: 2, failed: 0 }).message, '↩️ 2 marcadores restaurados.');
  const esHtml = buildBookmarkBackupHtml([{ id: '0', title: '', children: [] }]);
  assert.match(esHtml, /<TITLE>Marcadores<\/TITLE>/);
  assert.match(esHtml, /<H1>Marcadores<\/H1>/);
  assert.match(esHtml, /Este archivo se generó automáticamente/);
  assert.match(esHtml, /<!-- Generado: /);
});

test('stored results with an old localized label still render', () => {
  useLocale('en');
  assert.equal(resultLabel({ label: 'No existe (404)' }), 'No existe (404)');
  assert.equal(resultLabel({ labelKey: 'labelNotFound', label: 'old text' }), 'Not found (404)');
});

test('numbers and dates use the active locale', () => {
  useLocale('en');
  const enNumber = formatNumber(1234567);
  const enDate = formatDateTime(new Date(2026, 0, 2, 15, 4));
  useLocale('es');
  const esNumber = formatNumber(1234567);
  const esDate = formatDateTime(new Date(2026, 0, 2, 15, 4));
  assert.notEqual(enNumber, esNumber);
  assert.match(enNumber, /1\D?234\D?567/);
  assert.match(esNumber, /1\D?234\D?567/);
  assert.ok(enDate.length > 0 && esDate.length > 0);
  assert.notEqual(enDate, esDate);
});

test('recovered folder name is localized and a legacy Spanish folder is reused', async () => {
  for (const [locale, expectedTitle] of [
    ['en', 'Bookmark Scrub - Recovered'],
    ['es', 'Bookmark Scrub - Recuperados'],
  ]) {
    const fake = createFakeChrome({
      locale,
      tree: makeTree([{
        id: '20',
        title: 'Temp',
        children: [{ id: '21', title: 'Orphan', url: 'https://orphan.test/' }],
      }]),
    });
    await loadBackground(fake);
    await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['21'] });
    await chrome.bookmarks.removeTree('20');
    const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
    assert.equal(undo.success, true);
    assert.ok(fake.__findFolderByTitle(expectedTitle));
  }

  const legacyFolder = { id: '99', title: 'Bookmark Scrub - Recuperados', children: [] };
  const fake = createFakeChrome({
    locale: 'en',
    tree: makeTree([{
      id: '20',
      title: 'Temp',
      children: [{ id: '21', title: 'Orphan', url: 'https://orphan.test/' }],
    }], [legacyFolder]),
  });
  await loadBackground(fake);
  await fake.__dispatchMessage({ action: 'deleteBookmarks', ids: ['21'] });
  await chrome.bookmarks.removeTree('20');
  const undo = await fake.__dispatchMessage({ action: 'undoLastDeletion' });
  assert.equal(undo.success, true);
  assert.equal(fake.__findFolderByTitle('Bookmark Scrub - Recovered'), null);
  assert.ok(fake.__findFolderByTitle('Bookmark Scrub - Recuperados'));
  const restored = fake.__bookmarks().find((bookmark) => bookmark.url === 'https://orphan.test/');
  assert.equal(restored.parentId, '99');
});

test('background sends localized errors and backup filenames', async () => {
  for (const [locale, permissionError, filenameStart, heading] of [
    ['en', 'Website access permission is needed to scan', 'bookmark-scrub-backup-', '<H1>Bookmarks</H1>'],
    ['es', 'Se necesita permiso de acceso a los sitios web para escanear', 'bookmark-scrub-respaldo-', '<H1>Marcadores</H1>'],
  ]) {
    const fake = createFakeChrome({
      locale,
      tree: makeTree([{ id: '10', title: 'A', url: 'https://a.test/' }]),
      grantedOrigins: [],
    });
    await loadBackground(fake, { online: true });
    const blocked = await fake.__dispatchMessage({ action: 'startScan' });
    assert.equal(blocked.success, false);
    assert.equal(blocked.permissionRequired, true);
    assert.equal(blocked.error, permissionError);

    const exported = await fake.__dispatchMessage({ action: 'exportBackup' });
    assert.equal(exported.success, true);
    assert.ok(exported.filename.startsWith(filenameStart));
    assert.match(exported.filename, /-\d{4}-\d{2}-\d{2}\.html$/);
    assert.match(exported.html, new RegExp(heading));
  }
});
