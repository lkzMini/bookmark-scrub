// Pure logic for Bookmark Scrub. Localized strings come from lib/i18n.js.

import { t, formatNumber, formatDateTime } from './i18n.js';

export function resultLabel(result, translate = t) {
  if (!result) return '';
  const base = result.labelKey
    ? translate(result.labelKey, result.labelParams || [])
    : (result.label || '');
  if (!result.restoredBeforeScan) return base;
  const marker = translate('checkedBeforeRestoring');
  if (!base) return marker;
  return base.endsWith(marker) ? base : `${base} · ${marker}`;
}

export function flattenBookmarks(nodes) {
  const bookmarks = [];
  function walk(node, path, index) {
    const currentPath = node.title
      ? [...path, node.title]
      : path;
    if (node.url) {
      bookmarks.push({
        id: node.id,
        parentId: node.parentId,
        index,
        title: node.title || t('untitled'),
        rawTitle: node.title || '',
        url: node.url,
        dateAdded: node.dateAdded,
        path: currentPath,
        folderPath: path,
      });
    }
    if (node.children) {
      node.children.forEach((child, childIndex) => {
        walk(child, currentPath, childIndex);
      });
    }
  }
  for (const root of nodes) walk(root, [], 0);
  return bookmarks;
}

export function formatFolderPath(bookmark, translate = t) {
  let folders = [];
  if (Array.isArray(bookmark?.folderPath) && bookmark.folderPath.length > 0) {
    folders = bookmark.folderPath;
  } else if (Array.isArray(bookmark?.path) && bookmark.path.length > 1) {
    // Older stored results only have the full path, which ends with the title.
    folders = bookmark.path.slice(0, -1);
  }
  const text = folders.filter(Boolean).join(' › ');
  return text || translate('folderRoot');
}

export function extractFolders(nodes) {
  const folders = [];
  function walk(node, path) {
    const currentPath = node.title ? [...path, node.title] : path;
    if (node.children && node.title) {
      folders.push({ id: node.id, title: node.title, path: currentPath });
      for (const child of node.children) walk(child, currentPath);
    } else if (node.children) {
      for (const child of node.children) walk(child, path);
    }
  }
  for (const root of nodes) walk(root, []);
  return folders;
}

export function stripFragment(value) {
  const text = String(value ?? '');
  const hashIndex = text.indexOf('#');
  return hashIndex >= 0 ? text.slice(0, hashIndex) : text;
}

export function classifyStatus(status, finalUrl, originalUrl) {
  // Fragments are never sent to the server, so a difference in the fragment
  // alone is not a redirect.
  const urlChanged = stripFragment(finalUrl) !== stripFragment(originalUrl);

  if (status >= 200 && status < 300) {
    if (urlChanged) {
      // fetch followed the automatic redirect to a 200
      return {
        type: 'redirected',
        labelKey: 'labelRedirectOk',
        labelParams: [],
        severity: 1,
        icon: '🔀',
        newUrl: finalUrl,
      };
    }
    return { type: 'ok', labelKey: 'labelOk', labelParams: [], severity: 0, icon: '✅' };
  }
  if (status === 301 || status === 302 || status === 307 || status === 308) {
    return {
      type: 'redirected',
      labelKey: 'labelRedirectStatus',
      labelParams: [String(status)],
      severity: 1,
      icon: '🔀',
      newUrl: urlChanged ? finalUrl : null,
    };
  }
  if (status === 404) {
    return { type: 'not_found', labelKey: 'labelNotFound', labelParams: [], severity: 3, icon: '💀' };
  }
  if (status === 410) {
    return { type: 'gone', labelKey: 'labelGone', labelParams: [], severity: 3, icon: '💀' };
  }
  // Everything else is unverified, never dead.
  return {
    type: 'unverified',
    labelKey: 'labelUnverifiedStatus',
    labelParams: [String(status)],
    severity: 1,
    icon: '❓',
  };
}

export function classifyFetchError(error) {
  const msg = error?.message || '';
  const name = error?.name || '';
  if (msg.includes('INVALID_URL')) {
    return { type: 'invalid_url', labelKey: 'labelInvalidUrl', labelParams: [], severity: 3, icon: '📛' };
  }
  if (name === 'AbortError' || /timed? ?out/i.test(msg) || msg.includes('TIMED_OUT') || msg.includes('net::ERR_TIMED_OUT')) {
    return {
      type: 'unverified',
      labelKey: 'labelTimeout',
      labelParams: [],
      severity: 1,
      icon: '⏳',
    };
  }
  // Chrome reports most network failures as a generic "Failed to fetch".
  // Never infer DNS, SSL or connection-refused failures from that text.
  return {
    type: 'unverified',
    labelKey: 'labelNetworkError',
    labelParams: [],
    severity: 1,
    icon: '❓',
  };
}

export function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export const SCAN_SCHEMA_VERSION = 2;

export const DEAD_RESULT_TYPES = ['not_found', 'gone', 'invalid_url'];

export function isDeadResultType(type) {
  return DEAD_RESULT_TYPES.includes(type);
}

export function summarizeResults(results) {
  let review = 0;
  let dead = 0;
  for (const result of results || []) {
    if (!result) continue;
    if (Number(result.severity) >= 1) review += 1;
    if (isDeadResultType(result.type)) dead += 1;
  }
  return { review, dead };
}

export function formatScanSummary(reviewCount, deadCount, translate = t) {
  const review = Number(reviewCount) || 0;
  const dead = Number(deadCount) || 0;
  const deadText = formatNumber(dead);
  if (review === 1) {
    return dead === 1
      ? translate('scanCompleteOneOne')
      : translate('scanCompleteOneOther', [deadText]);
  }
  const reviewText = formatNumber(review);
  return dead === 1
    ? translate('scanCompleteOtherOne', [reviewText])
    : translate('scanCompleteOtherOther', [reviewText, deadText]);
}

export function allBookmarksConfirmedDead(bookmarkIds, results) {
  if (!Array.isArray(bookmarkIds) || bookmarkIds.length === 0) return false;
  if (!Array.isArray(results)) return false;
  const byId = new Map(results.map((r) => [String(r.bookmarkId), r]));
  return bookmarkIds.every((id) => {
    const result = byId.get(String(id));
    return Boolean(result) && isDeadResultType(result.type);
  });
}

export function getDuplicateSelectionWarnings(duplicates, selectedIds, results) {
  const selected = new Set([...selectedIds].map(String));
  let allDeadGroups = 0;
  let protectedGroups = 0;
  for (const group of duplicates || []) {
    const ids = (group.bookmarks || []).map((b) => String(b.id));
    if (ids.length < 2) continue;
    if (!ids.every((id) => selected.has(id))) continue;
    if (allBookmarksConfirmedDead(ids, results)) {
      allDeadGroups++;
    } else {
      protectedGroups++;
    }
  }
  return { allDeadGroups, protectedGroups };
}

export function formatDeleteResult(result) {
  if (!result || !result.success) {
    return {
      type: 'error',
      message: t('deleteErrorPrefix', [result?.error || t('deleteErrorFallback')]),
    };
  }
  const deleted = Array.isArray(result.deletedIds)
    ? result.deletedIds.length
    : (result.deleted || 0);
  const skipped = Array.isArray(result.skipped) ? result.skipped : [];
  const errors = Array.isArray(result.errors) ? result.errors : [];
  const kept = skipped.length + errors.length;
  const base = deleted === 1
    ? t('deleteResultOne')
    : t('deleteResultOther', [String(deleted)]);
  if (kept === 0) return { type: 'success', message: base };

  const duplicateKept = skipped.filter((s) => s.reason === 'duplicate_group').length;
  const keepKept = skipped.filter((s) => s.reason === 'keep').length;
  const failed = errors.length;
  const parts = [];
  if (duplicateKept > 0) {
    parts.push(duplicateKept === 1
      ? t('deletePartDuplicateOne')
      : t('deletePartDuplicateOther', [String(duplicateKept)]));
  }
  if (keepKept > 0) {
    parts.push(keepKept === 1
      ? t('deletePartKeepOne')
      : t('deletePartKeepOther', [String(keepKept)]));
  }
  if (failed > 0) {
    parts.push(failed === 1
      ? t('deletePartFailedOne')
      : t('deletePartFailedOther', [String(failed)]));
  }
  const keptText = kept === 1
    ? t('deleteResultKeptSuffixOne', [parts.join(', ')])
    : t('deleteResultKeptSuffixOther', [String(kept), parts.join(', ')]);
  return {
    type: deleted === 0 || failed > 0 ? 'error' : 'success',
    message: `${base}${keptText}`,
  };
}

export function formatUndoResult(result) {
  if (!result || !result.success) {
    return {
      type: 'error',
      message: t('undoErrorPrefix', [result?.error || t('undoErrorFallback')]),
    };
  }
  const restored = result.restored || 0;
  const failed = result.failed || 0;
  if (failed > 0) {
    if (restored === 1 && failed === 1) {
      return { type: 'error', message: t('undoPartialOneOne') };
    }
    if (restored === 1) {
      return { type: 'error', message: t('undoPartialOneOther', [String(failed)]) };
    }
    if (failed === 1) {
      return { type: 'error', message: t('undoPartialOtherOne', [String(restored)]) };
    }
    return {
      type: 'error',
      message: t('undoPartialOtherOther', [String(restored), String(failed)]),
    };
  }
  return {
    type: 'success',
    message: restored === 1
      ? t('undoSuccessOne')
      : t('undoSuccessOther', [String(restored)]),
  };
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Builds a standard Netscape bookmark file that Chrome can import.
export function buildBookmarkBackupHtml(tree) {
  const title = escapeHtml(t('backupFileTitle'));
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    `<!-- ${t('backupFileComment')} -->`,
    `<!-- ${escapeHtml(t('backupGeneratedOn', [formatDateTime(Date.now())]))} -->`,
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    `<TITLE>${title}</TITLE>`,
    `<H1>${title}</H1>`,
    '<DL><p>',
  ];

  function addDateAttr(node) {
    if (!node.dateAdded) return '';
    return ` ADD_DATE="${Math.floor(node.dateAdded / 1000)}"`;
  }

  function walk(node, depth) {
    const indent = '    '.repeat(depth);
    if (node.url !== undefined) {
      lines.push(`${indent}<DT><A HREF="${escapeHtml(node.url)}"${addDateAttr(node)}>${escapeHtml(node.title || '')}</A>`);
      return;
    }
    if (node.children) {
      const hasTitle = Boolean(node.title);
      if (hasTitle) {
        lines.push(`${indent}<DT><H3${addDateAttr(node)}>${escapeHtml(node.title)}</H3>`);
        lines.push(`${indent}<DL><p>`);
      }
      for (const child of node.children) {
        walk(child, hasTitle ? depth + 1 : depth);
      }
      if (hasTitle) {
        lines.push(`${indent}</DL><p>`);
      }
    }
  }

  for (const root of tree) walk(root, 1);
  lines.push('</DL><p>');
  return lines.join('\n') + '\n';
}

export function normalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname
      .replace(/^www\./i, '')
      .toLowerCase();
    const port = u.port ? `:${u.port}` : '';
    // http/https, www and a trailing slash are treated as possible duplicates.
    // Query string and fragment are kept as part of the comparison.
    const protocol = 'https';
    const path = u.pathname.replace(/\/$/, '') || '/';
    return `${protocol}://${host}${port}${path}${u.search}${u.hash}`;
  } catch {
    return rawUrl.toLowerCase().trim();
  }
}

export function sortDuplicateGroup(group) {
  return [...(group?.bookmarks || [])].sort(
    (a, b) => (a.dateAdded || 0) - (b.dateAdded || 0)
  );
}

export function findDuplicates(allBookmarks) {
  const map = new Map();

  for (const bm of allBookmarks) {
    const key = normalizeUrl(bm.url);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(bm);
  }

  const groups = [];
  for (const [normalized, items] of map) {
    if (items.length > 1) {
      const exact = items.every((item) => item.url === items[0].url);
      groups.push({
        normalizedUrl: normalized,
        count: items.length,
        kind: exact ? 'exact' : 'possible',
        labelKey: exact ? 'duplicateExact' : 'duplicatePossible',
        bookmarks: items,
        // First in creation order is the "original"
      });
    }
  }

  return groups.sort((a, b) => b.count - a.count);
}
