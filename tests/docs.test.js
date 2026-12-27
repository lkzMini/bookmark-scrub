import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('README documents purpose, install, usage, results, undo, permissions, limits and tests', async () => {
  const readme = await read('README.md');
  assert.match(readme, /## What it does/);
  assert.match(readme, /## What it never does/);
  assert.match(readme, /## Install from the release zip/);
  assert.match(readme, /chrome:\/\/extensions/);
  assert.match(readme, /Developer mode/);
  assert.match(readme, /Load unpacked/);
  assert.match(readme, /## Usage/);
  assert.match(readme, /## Result meanings/);
  assert.match(readme, /## Undo and backup/);
  assert.match(readme, /## Permissions/);
  assert.match(readme, /## Known limits/);
  assert.match(readme, /## Tests/);
  assert.match(readme, /## Resumen en español/);

  // Spanish summary is at the end of the README.
  const englishPart = readme.slice(0, readme.indexOf('## Resumen en español'));
  const spanishPart = readme.slice(readme.indexOf('## Resumen en español'));
  assert.ok(englishPart.length > spanishPart.length / 2);
  assert.match(spanishPart, /Qué hace/);
  assert.match(spanishPart, /Qué nunca hace/);
  assert.match(spanishPart, /Instalación desde el zip/);
  assert.match(spanishPart, /Uso/);
  assert.match(spanishPart, /Permisos/);
  assert.match(spanishPart, /Límites conocidos/);
  assert.match(spanishPart, /Pruebas/);

  for (const permission of [
    '`bookmarks`',
    '`storage`',
    '`alarms`',
    '`http://*/*`',
    '`https://*/*`',
    'optional',
  ]) {
    assert.ok(readme.includes(permission), `README missing ${permission}`);
  }
});

test('privacy policy explains local storage and the only outgoing requests', async () => {
  const privacy = await read('PRIVACY.md');
  assert.match(privacy, /chrome\.storage\.local/);
  assert.match(privacy, /does not use `chrome\.storage\.sync`/);
  assert.match(privacy, /HTTP status and final URL/i);
  assert.match(privacy, /credentials: "omit"/);
  assert.match(privacy, /no analytics/i);
  assert.match(privacy, /No request is sent to any Bookmark Scrub server/);
  assert.match(privacy, /uninstalling Bookmark Scrub or clearing the extension/i);
});

test('license, changelog and package metadata are present', async () => {
  const license = await read('LICENSE');
  assert.match(license, /^MIT License\n/);
  assert.ok(license.includes('Copyright (c) 2026 lkzMini'));
  assert.match(license, /Permission is hereby granted, free of charge/);

  const changelog = await read('CHANGELOG.md');
  assert.match(changelog, /^# Changelog/);
  assert.match(changelog, /## \[1\.0\.0\] - \d{4}-\d{2}-\d{2}/);

  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.license, 'MIT');
});

test('docs contain no image placeholders, local paths or email addresses', async () => {
  for (const file of ['README.md', 'PRIVACY.md', 'LICENSE', 'CHANGELOG.md']) {
    const text = await read(file);
    assert.doesNotMatch(text, /!\[[^\]]*\]\([^)]*\)/, `${file} has an image`);
    assert.doesNotMatch(text, /<img\b/i, `${file} has an image tag`);
    assert.doesNotMatch(text, /\b[A-Za-z]:\\/, `${file} has a Windows local path`);
    assert.doesNotMatch(text, /\/(?:Users|home|root)\//, `${file} has a Unix local path`);
    assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, `${file} has an email address`);
    assert.doesNotMatch(text, /\b(?:localhost|127\.0\.0\.1)\b/, `${file} has a local address`);
  }
});
