import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readZipEntries, verifyExtracted } from '../scripts/package.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');

test('package script creates a verified zip with only the extension files', () => {
  execFileSync(process.execPath, ['scripts/package.mjs'], { cwd: ROOT, stdio: 'pipe' });

  const pkg = JSON.parse(read('package.json'));
  const zipPath = path.join(ROOT, 'dist', `bookmark-scrub-${pkg.version}.zip`);
  assert.ok(existsSync(zipPath), 'zip was not created');

  const entries = readZipEntries(readFileSync(zipPath));
  const names = entries.map((entry) => entry.name).sort();

  const expected = [
    'LICENSE',
    '_locales/en/messages.json',
    '_locales/es/messages.json',
    'background.js',
    'full.css',
    'full.html',
    'icons/icon128.png',
    'icons/icon16.png',
    'icons/icon48.png',
    'lib/a11y.js',
    'lib/i18n.js',
    'lib/logic.js',
    'manifest.json',
    'popup.css',
    'popup.html',
    'popup.js',
  ];
  assert.deepEqual(names, expected);

  for (const forbidden of [
    /^tests\//,
    /^\.git\//,
    /^PROGRESS\.md$/,
    /^package(-lock)?\.json$/,
    /^scripts\//,
    /^\.github\//,
    /^README\.md$/,
    /^PRIVACY\.md$/,
    /^CHANGELOG\.md$/,
    /^docs\//,
  ]) {
    assert.equal(names.some((name) => forbidden.test(name)), false, `zip must not contain ${forbidden}`);
  }

  // Every entry is byte-identical to the source file.
  for (const entry of entries) {
    const source = readFileSync(path.join(ROOT, entry.name));
    assert.ok(source.equals(entry.data), `${entry.name} differs from source`);
  }
});

test('zip contains every file named by manifest and pages', () => {
  const entries = readZipEntries(readFileSync(path.join(ROOT, 'dist', 'bookmark-scrub-1.0.0.zip')));
  const names = new Set(entries.map((entry) => entry.name));
  const manifest = JSON.parse(read('manifest.json'));

  assert.ok(names.has('manifest.json'));
  assert.ok(names.has(manifest.background.service_worker));
  assert.ok(names.has(manifest.action.default_popup));
  for (const icon of [
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
  ]) {
    assert.ok(names.has(icon), `missing icon ${icon}`);
  }
  for (const locale of ['en', 'es']) {
    const relative = `_locales/${locale}/messages.json`;
    if (names.has(relative)) {
      assert.doesNotThrow(() => JSON.parse(read(relative)));
    }
  }
  assert.ok(names.has(`_locales/${manifest.default_locale}/messages.json`));

  for (const page of ['popup.html', 'full.html']) {
    const html = read(page);
    for (const match of html.matchAll(/\b(?:src|href)="([^"]+)"/g)) {
      const ref = match[1];
      if (/^(?:https?:|#|data:|mailto:)/.test(ref)) continue;
      const relative = ref.replace(/^\.\//, '').split(/[?#]/)[0];
      assert.ok(names.has(relative), `${page} references missing ${relative}`);
    }
  }
});

test('extraction verification fails when a page asset is missing', () => {
  const entries = readZipEntries(readFileSync(path.join(ROOT, 'dist', 'bookmark-scrub-1.0.0.zip')));
  const tempDir = mkdtempSync(path.join(tmpdir(), 'bookmark-scrub-test-'));
  try {
    for (const entry of entries) {
      if (entry.name === 'popup.js') continue;
      const destination = path.join(tempDir, entry.name);
      mkdirSync(path.dirname(destination), { recursive: true });
      writeFileSync(destination, entry.data);
    }
    assert.throws(() => verifyExtracted(tempDir), /popup\.js/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('package script uses only Node built-ins and system tools', () => {
  const source = read('scripts/package.mjs');
  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(imports.length > 0);
  for (const specifier of imports) {
    assert.ok(specifier.startsWith('node:'), `unexpected dependency ${specifier}`);
  }
  assert.doesNotMatch(source, /node_modules|require\(/);
});

test('GitHub Actions workflow runs node --test on every push with read-only permissions', () => {
  const workflow = read('.github/workflows/test.yml');
  assert.match(workflow, /^on:\s*(\[push\]|push|(?:\r?\n\s+push:))/m);
  assert.match(workflow, /^permissions:\s*\r?\n\s+contents:\s*read\s*$/m);
  assert.doesNotMatch(workflow, /permissions:[^\n]*\n(?:\s+[^\n]*\n){0,4}\s+[a-z-]+:\s*write/);
  assert.match(workflow, /run:\s*node --test/);
  assert.match(workflow, /actions\/checkout@/);
  assert.match(workflow, /actions\/setup-node@/);
});
