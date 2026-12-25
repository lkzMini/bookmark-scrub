// Pure logic for Bookmark Scrub. No chrome.* or DOM dependencies.

export function flattenBookmarks(nodes) {
  const bookmarks = [];
  function walk(node, path) {
    const currentPath = node.title
      ? [...path, node.title]
      : path;
    if (node.url) {
      bookmarks.push({
        id: node.id,
        parentId: node.parentId,
        title: node.title || '(sin título)',
        url: node.url,
        dateAdded: node.dateAdded,
        path: currentPath,
      });
    }
    if (node.children) {
      for (const child of node.children) {
        walk(child, currentPath);
      }
    }
  }
  for (const root of nodes) walk(root, []);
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

export function classifyStatus(status, finalUrl, originalUrl) {
  const urlChanged = finalUrl !== originalUrl;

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
  if (status === 401) return { type: 'auth_required', label: 'Requiere auth (401)', severity: 2, icon: '🔒' };
  if (status === 403) return { type: 'forbidden', label: 'Prohibido (403)', severity: 2, icon: '🚫' };
  if (status === 404) return { type: 'not_found', label: 'No existe (404)', severity: 3, icon: '💀' };
  if (status === 410) return { type: 'gone', label: 'Eliminado (410)', severity: 3, icon: '💀' };
  if (status === 429) return { type: 'rate_limited', label: 'Rate limited (429)', severity: 1, icon: '⏳' };
  if (status >= 500 && status < 600) {
    return { type: 'server_error', label: `Error servidor (${status})`, severity: 2, icon: '⚠️' };
  }
  return { type: 'unknown', label: `Código ${status}`, severity: 1, icon: '❓' };
}

export function classifyFetchError(error) {
  const msg = error?.message || '';
  if (error?.name === 'AbortError' || /timed? ?out/i.test(msg) || msg.includes('TIMED_OUT') || msg.includes('net::ERR_TIMED_OUT')) {
    return { type: 'timeout', label: 'Timeout', severity: 2, icon: '⏰' };
  }
  if (msg.includes('NAME_NOT_RESOLVED') || msg.includes('DNS')) {
    return { type: 'dns_failure', label: 'DNS no resuelve', severity: 3, icon: '🌐' };
  }
  if (msg.includes('CERT') || msg.includes('SSL') || msg.includes('SECURE') || msg.includes('CERT_AUTHORITY_INVALID')) {
    return { type: 'ssl_error', label: 'Error SSL', severity: 2, icon: '🔐' };
  }
  if (msg.includes('CONNECTION_REFUSED') || msg.includes('ERR_CONNECTION_REFUSED')) {
    return { type: 'connection_refused', label: 'Conexión rechazada', severity: 3, icon: '🚫' };
  }
  if (msg.includes('CONNECTION_RESET') || msg.includes('ERR_CONNECTION_RESET')) {
    return { type: 'connection_reset', label: 'Conexión reseteada', severity: 2, icon: '🔌' };
  }
  if (msg.includes('INVALID_URL')) {
    return { type: 'invalid_url', label: 'URL inválida', severity: 3, icon: '📛' };
  }
  if (msg.includes('Failed to fetch') || msg.includes('ERR_FAILED') || msg.includes('ERR_EMPTY_RESPONSE')) {
    return { type: 'network_error', label: 'Error de red', severity: 2, icon: '🌐' };
  }
  if (msg.includes('ERR_INTERNET_DISCONNECTED')) {
    return { type: 'no_internet', label: 'Sin internet', severity: 1, icon: '📡' };
  }
  return { type: 'unknown_error', label: 'Error desconocido', severity: 2, icon: '❓' };
}

export function normalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname
      .replace(/^www\./i, '')
      .toLowerCase();
    // Prefer https as canonical
    const protocol = 'https';
    const path = u.pathname.replace(/\/$/, '') || '/';
    return `${protocol}://${host}${path}${u.search}`;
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
      groups.push({
        normalizedUrl: normalized,
        count: items.length,
        bookmarks: items,
        // First in creation order is the "original"
      });
    }
  }

  return groups.sort((a, b) => b.count - a.count);
}
