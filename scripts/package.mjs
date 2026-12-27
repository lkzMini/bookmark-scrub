// Builds dist/bookmark-scrub-<version>.zip containing only the extension files.
// Uses only Node.js built-ins so it works on Windows, macOS and Linux.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Files and folders that belong in the published package, relative to the root.
const PACKAGE_ENTRIES = [
  'manifest.json',
  'background.js',
  'popup.js',
  'popup.html',
  'full.html',
  'popup.css',
  'full.css',
  'lib',
  'icons',
  '_locales',
  'LICENSE',
];

const FORBIDDEN_PATTERNS = [
  /^tests\//,
  /^\.git\//,
  /^PROGRESS\.md$/,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^scripts\//,
  /^\.github\//,
  /\.test\.js$/,
];

// ------------------------------------------------------------
// CRC32 (IEEE 802.3)
// ------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ------------------------------------------------------------
// Zip helpers
// ------------------------------------------------------------

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

function collectFiles(root = ROOT, entries = PACKAGE_ENTRIES) {
  const files = [];
  for (const entry of entries) {
    const full = path.join(root, entry);
    if (!existsSync(full)) {
      throw new Error(`Missing package entry: ${entry}`);
    }
    const stats = statSync(full);
    if (stats.isDirectory()) {
      const names = readdirSync(full, { recursive: true })
        .map((name) => String(name).split(path.sep).join('/'))
        .sort();
      for (const name of names) {
        const child = path.join(full, name);
        if (statSync(child).isFile()) {
          files.push(`${entry}/${name}`);
        }
      }
    } else if (stats.isFile()) {
      files.push(entry);
    }
  }
  const unique = [...new Set(files)].sort();
  for (const file of unique) {
    if (FORBIDDEN_PATTERNS.some((pattern) => pattern.test(file))) {
      throw new Error(`Refusing to package forbidden file: ${file}`);
    }
  }
  return unique;
}

function createZip(root, relativeFiles) {
  const { time, day } = dosDateTime();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const relative of relativeFiles) {
    const data = readFileSync(path.join(root, relative));
    const compressed = deflateRawSync(data, { level: 9 });
    const name = Buffer.from(relative, 'utf8');
    const crc = crc32(data);
    const method = 8;
    const flags = 0x0800;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, name, compressed);
    centralParts.push(central, name);
    offset += local.length + name.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(relativeFiles.length, 8);
  end.writeUInt16LE(relativeFiles.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, end]);
}

export function readZipEntries(zipBuffer) {
  let endOffset = -1;
  for (let i = zipBuffer.length - 22; i >= 0; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      endOffset = i;
      break;
    }
  }
  if (endOffset < 0) throw new Error('Invalid zip: end of central directory not found');
  const total = zipBuffer.readUInt16LE(endOffset + 10);
  let cursor = zipBuffer.readUInt32LE(endOffset + 16);
  const entries = [];
  for (let i = 0; i < total; i++) {
    if (zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Invalid zip: bad central directory header');
    }
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const crc = zipBuffer.readUInt32LE(cursor + 16);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const size = zipBuffer.readUInt32LE(cursor + 24);
    const nameLength = zipBuffer.readUInt16LE(cursor + 28);
    const extraLength = zipBuffer.readUInt16LE(cursor + 30);
    const commentLength = zipBuffer.readUInt16LE(cursor + 32);
    const localOffset = zipBuffer.readUInt32LE(cursor + 42);
    const name = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');

    const localNameLength = zipBuffer.readUInt16LE(localOffset + 26);
    const localExtraLength = zipBuffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = zipBuffer.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = inflateRawSync(compressed);
    else throw new Error(`Unsupported zip compression method: ${method}`);

    if (data.length !== size) throw new Error(`Zip size mismatch for ${name}`);
    if (crc32(data) !== crc) throw new Error(`Zip CRC mismatch for ${name}`);

    entries.push({ name, data });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

// ------------------------------------------------------------
// Verification
// ------------------------------------------------------------

function extractReferencedAssets(html) {
  const refs = [];
  for (const match of html.matchAll(/\b(?:src|href)="([^"]+)"/g)) {
    const ref = match[1];
    if (/^(?:https?:|#|data:|mailto:)/.test(ref)) continue;
    refs.push(ref.replace(/^\.\//, '').split(/[?#]/)[0]);
  }
  return refs;
}

export function verifyExtracted(extractDir) {
  const manifestPath = path.join(extractDir, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error('manifest.json is missing from the zip');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

  const required = new Set(['manifest.json']);
  if (manifest.background?.service_worker) required.add(manifest.background.service_worker);
  if (manifest.action?.default_popup) required.add(manifest.action.default_popup);
  for (const group of [manifest.icons, manifest.action?.default_icon]) {
    for (const icon of Object.values(group || {})) required.add(icon);
  }
  if (manifest.default_locale) {
    required.add(`_locales/${manifest.default_locale}/messages.json`);
  }
  if (manifest.name?.startsWith('__MSG_')) required.add('_locales/en/messages.json');

  for (const relative of [...required]) {
    if (!existsSync(path.join(extractDir, relative))) {
      throw new Error(`File referenced by manifest is missing: ${relative}`);
    }
    if (relative.endsWith('.html')) {
      const html = readFileSync(path.join(extractDir, relative), 'utf8');
      for (const ref of extractReferencedAssets(html)) {
        required.add(ref);
      }
    }
  }

  for (const relative of [...required]) {
    if (!existsSync(path.join(extractDir, relative))) {
      throw new Error(`File referenced by a page is missing: ${relative}`);
    }
  }
  return [...required].sort();
}

export function packageExtension({ root = ROOT, verify = true } = {}) {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const files = collectFiles(root);
  const zipBuffer = createZip(root, files);
  const distDir = path.join(root, 'dist');
  mkdirSync(distDir, { recursive: true });
  const zipName = `bookmark-scrub-${pkg.version}.zip`;
  const zipPath = path.join(distDir, zipName);
  writeFileSync(zipPath, zipBuffer);

  const entries = readZipEntries(zipBuffer);
  const names = entries.map((entry) => entry.name);
  if (names.length !== files.length) throw new Error('Zip entry count mismatch');
  for (const file of files) {
    if (!names.includes(file)) throw new Error(`Zip is missing ${file}`);
  }

  let verified = [];
  if (verify) {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'bookmark-scrub-verify-'));
    try {
      for (const entry of entries) {
        const destination = path.join(tempDir, entry.name);
        mkdirSync(path.dirname(destination), { recursive: true });
        writeFileSync(destination, entry.data);
      }
      verified = verifyExtracted(tempDir);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  return { zipPath, files, verified };
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const { zipPath, files, verified } = packageExtension();
  console.log(`Created ${path.relative(ROOT, zipPath)} (${files.length} files)`);
  console.log(`Verified ${verified.length} referenced files after extracting to a temp folder`);
}
