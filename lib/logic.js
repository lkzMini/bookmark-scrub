// Pure logic for Bookmark Scrub. No chrome.* or DOM dependencies.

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
        title: node.title || '(sin título)',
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
        label: 'Redirige (→ 200)',
        severity: 1,
        icon: '🔀',
        newUrl: finalUrl,
      };
    }
    return { type: 'ok', label: 'OK', severity: 0, icon: '✅' };
  }
  if (status === 301 || status === 302 || status === 307 || status === 308) {
    return {
      type: 'redirected',
      label: `Redirige (${status})`,
      severity: 1,
      icon: '🔀',
      newUrl: urlChanged ? finalUrl : null,
    };
  }
  if (status === 404) return { type: 'not_found', label: 'No existe (404)', severity: 3, icon: '💀' };
  if (status === 410) return { type: 'gone', label: 'Eliminado (410)', severity: 3, icon: '💀' };
  // Everything else is unverified, never dead.
  return {
    type: 'unverified',
    label: `No se pudo comprobar (${status})`,
    severity: 1,
    icon: '❓',
  };
}

export function classifyFetchError(error) {
  const msg = error?.message || '';
  const name = error?.name || '';
  if (msg.includes('INVALID_URL')) {
    return { type: 'invalid_url', label: 'URL inválida', severity: 3, icon: '📛' };
  }
  if (name === 'AbortError' || /timed? ?out/i.test(msg) || msg.includes('TIMED_OUT') || msg.includes('net::ERR_TIMED_OUT')) {
    return { type: 'unverified', label: 'No se pudo comprobar (timeout)', severity: 1, icon: '⏳' };
  }
  // Chrome reports most network failures as a generic "Failed to fetch".
  // Never infer DNS, SSL or connection-refused failures from that text.
  return {
    type: 'unverified',
    label: 'No se pudo comprobar (error de red)',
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
      message: `Error: ${result?.error || 'no se pudo eliminar'}`,
    };
  }
  const deleted = Array.isArray(result.deletedIds)
    ? result.deletedIds.length
    : (result.deleted || 0);
  const skipped = Array.isArray(result.skipped) ? result.skipped : [];
  const errors = Array.isArray(result.errors) ? result.errors : [];
  const kept = skipped.length + errors.length;
  const base = `🧹 ${deleted} marcador${deleted !== 1 ? 'es' : ''} eliminado${deleted !== 1 ? 's' : ''}.`;
  if (kept === 0) return { type: 'success', message: base };

  const duplicateKept = skipped.filter((s) => s.reason === 'duplicate_group').length;
  const keepKept = skipped.filter((s) => s.reason === 'keep').length;
  const failed = errors.length;
  const parts = [];
  if (duplicateKept > 0) parts.push(`${duplicateKept} por protección de duplicados`);
  if (keepKept > 0) parts.push(`${keepKept} marcados para conservar`);
  if (failed > 0) parts.push(`${failed} no se pudieron eliminar`);
  return {
    type: deleted === 0 || failed > 0 ? 'error' : 'success',
    message: `${base} Se conservaron ${kept} marcador${kept !== 1 ? 'es' : ''}: ${parts.join(', ')}.`,
  };
}

export function formatUndoResult(result) {
  if (!result || !result.success) {
    return {
      type: 'error',
      message: `Error al deshacer: ${result?.error || 'no se pudo deshacer'}`,
    };
  }
  const restored = result.restored || 0;
  const failed = result.failed || 0;
  if (failed > 0) {
    return {
      type: 'error',
      message: `Se restauraron ${restored} marcador${restored !== 1 ? 'es' : ''}, pero ${failed} no se pudieron restaurar y quedan pendientes.`,
    };
  }
  return {
    type: 'success',
    message: `↩️ ${restored} marcador${restored !== 1 ? 'es' : ''} restaurado${restored !== 1 ? 's' : ''}.`,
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
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file. It will be read and overwritten. DO NOT EDIT! -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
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
        label: exact ? 'Duplicado exacto' : 'Posible duplicado',
        bookmarks: items,
        // First in creation order is the "original"
      });
    }
  }

  return groups.sort((a, b) => b.count - a.count);
}
