import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

function markdownImages(markdown) {
  return [...markdown.matchAll(/!\[([^\]]*)\]\(([^)]*)\)/g)].map((match) => ({
    alt: match[1].trim(),
    source: match[2].trim(),
  }));
}

async function listImageFiles(dirUrl, prefix = '') {
  const entries = await readdir(dirUrl, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...await listImageFiles(new URL(`${entry.name}/`, dirUrl), relative));
    } else if (entry.isFile()) {
      files.push(`docs/images/${relative}`);
    }
  }
  return files.sort();
}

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

test('README images come from docs/images, exist, have alt text and are all used', async () => {
  const readme = await read('README.md');
  assert.equal(
    markdownImages(readme).length,
    (readme.match(/!\[/g) || []).length,
    'README.md has malformed or reference-style image syntax'
  );
  assert.doesNotMatch(readme, /<img\b/i, 'README.md has an HTML image tag');

  const images = markdownImages(readme);
  const used = new Set();
  for (const image of images) {
    assert.ok(image.alt.length > 0, `${image.source || 'image'} has no alt text`);
    assert.match(
      image.source,
      /^docs\/images\/[A-Za-z0-9._-]+$/,
      `README.md image must use a relative path under docs/images: ${image.source}`
    );

    let info;
    try {
      info = await stat(new URL(`../${image.source}`, import.meta.url));
    } catch {
      assert.fail(`README.md image does not exist: ${image.source}`);
    }
    assert.ok(info.isFile(), `README.md image is not a file: ${image.source}`);
    used.add(image.source);
  }

  const available = await listImageFiles(new URL('../docs/images/', import.meta.url));
  assert.ok(available.length > 0, 'docs/images has no image files');
  assert.deepEqual([...used].sort(), available, 'every file in docs/images must be used by README.md');
});

test('privacy policy, license and changelog have no images', async () => {
  for (const file of ['PRIVACY.md', 'LICENSE', 'CHANGELOG.md']) {
    const text = await read(file);
    assert.doesNotMatch(text, /!\[[^\]]*\]\([^)]*\)/, `${file} has an image`);
    assert.doesNotMatch(text, /<img\b/i, `${file} has an image tag`);
  }
});

test('docs contain no local paths, local addresses or email addresses', async () => {
  for (const file of ['README.md', 'PRIVACY.md', 'LICENSE', 'CHANGELOG.md']) {
    const text = await read(file);
    assert.doesNotMatch(text, /\b[A-Za-z]:\\/, `${file} has a Windows local path`);
    assert.doesNotMatch(text, /\/(?:Users|home|root)\//, `${file} has a Unix local path`);
    assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, `${file} has an email address`);
    assert.doesNotMatch(text, /\b(?:localhost|127\.0\.0\.1)\b/, `${file} has a local address`);
  }
});
