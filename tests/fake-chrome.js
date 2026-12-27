// Small in-memory fake of the chrome extension APIs used by background.js.
import { readFileSync } from 'node:fs';

const LOCALIZED_MESSAGES = {
  en: JSON.parse(readFileSync(new URL('../_locales/en/messages.json', import.meta.url), 'utf8')),
  es: JSON.parse(readFileSync(new URL('../_locales/es/messages.json', import.meta.url), 'utf8')),
};

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function createFakeChrome(options = {}) {
  let nextId = options.nextId || 100;
  let uiLocale = options.locale || 'en';
  let storage = new Map(Object.entries(options.storage || {}));
  const nodes = new Map();
  const roots = [];

  function addNode(parentId, spec) {
    const id = String(spec.id ?? nextId++);
    const node = {
      id,
      parentId,
      title: spec.title || '',
      url: spec.url,
      dateAdded: spec.dateAdded ?? 1000 + Number(id),
      children: spec.children ? [] : undefined,
    };
    nodes.set(id, node);
    if (spec.children) {
      for (const child of spec.children) {
        node.children.push(addNode(id, child));
      }
    }
    return node;
  }

  // Default Chrome-like root tree.
  const treeSpec = options.tree || [
    {
      id: '0',
      title: '',
      children: [
        {
          id: '1',
          title: 'Bookmarks bar',
          children: [
            { id: '10', title: 'Example', url: 'https://example.com/', children: undefined },
          ],
        },
        { id: '2', title: 'Other bookmarks', children: [] },
        { id: '3', title: 'Mobile bookmarks', children: [] },
      ],
    },
  ];
  for (const root of treeSpec) roots.push(addNode(undefined, root));

  function getNode(id) {
    return nodes.get(String(id));
  }

  function toPublic(node) {
    const parent = node.parentId ? nodes.get(node.parentId) : null;
    const index = parent ? parent.children.indexOf(node) : 0;
    const result = {
      id: node.id,
      parentId: node.parentId,
      index,
      title: node.title,
      dateAdded: node.dateAdded,
    };
    if (node.url !== undefined) result.url = node.url;
    return result;
  }

  function toTree(node) {
    const result = {
      id: node.id,
      title: node.title,
      dateAdded: node.dateAdded,
    };
    if (node.parentId !== undefined) result.parentId = node.parentId;
    if (node.url !== undefined) result.url = node.url;
    if (node.children) {
      result.children = node.children.map(toTree);
    }
    return result;
  }

  function detach(node) {
    const parent = nodes.get(node.parentId);
    if (parent && parent.children) {
      const idx = parent.children.indexOf(node);
      if (idx >= 0) parent.children.splice(idx, 1);
    }
    nodes.delete(node.id);
  }

  const runtimeListeners = { message: [], startup: [], installed: [] };
  const alarmListeners = [];
  const permissionListeners = { added: [], removed: [] };
  const alarms = new Map();
  const sentMessages = [];
  let failStorageSet = false;
  let failStorageSetTimes = 0;
  const grantedOrigins = new Set(
    options.grantedOrigins !== undefined
      ? options.grantedOrigins
      : ['http://*/*', 'https://*/*']
  );
  const requestedPermissions = [];

  const fake = {
    __state: {
      nodes,
      roots,
      storage,
      alarms,
      sentMessages,
      grantedOrigins,
      requestedPermissions,
      get failStorageSet() {
        return failStorageSet;
      },
      set failStorageSet(value) {
        failStorageSet = value;
      },
      failNextStorageSet(times = 1) {
        failStorageSetTimes = times;
      },
    },

    bookmarks: {
      async getTree() {
        return roots.map(toTree);
      },
      async get(id) {
        const node = getNode(id);
        if (!node) throw new Error(`Can't find bookmark for id.`);
        return [toPublic(node)];
      },
      async getChildren(id) {
        const node = getNode(id);
        if (!node) throw new Error(`Can't find bookmark for id.`);
        return (node.children || []).map(toPublic);
      },
      async remove(id) {
        const node = getNode(id);
        if (!node) throw new Error(`Can't find bookmark for id.`);
        if (node.children) throw new Error(`Can't remove a folder with remove().`);
        detach(node);
      },
      async removeTree(id) {
        const node = getNode(id);
        if (!node) throw new Error(`Can't find bookmark for id.`);
        const removeRecursive = (n) => {
          if (n.children) {
            for (const child of [...n.children]) removeRecursive(child);
          }
          detach(n);
        };
        removeRecursive(node);
      },
      async create(bookmark) {
        const parent = getNode(bookmark.parentId);
        if (!parent || !parent.children) {
          throw new Error(`Can't find parent bookmark for id.`);
        }
        const id = String(nextId++);
        const node = {
          id,
          parentId: parent.id,
          title: bookmark.title || '',
          url: bookmark.url,
          dateAdded: Date.now(),
          children: bookmark.url === undefined ? [] : undefined,
        };
        nodes.set(id, node);
        if (bookmark.index === undefined || bookmark.index === null) {
          parent.children.push(node);
        } else if (bookmark.index < 0 || bookmark.index > parent.children.length) {
          throw new Error('Index out of bounds.');
        } else {
          parent.children.splice(bookmark.index, 0, node);
        }
        return toPublic(node);
      },
    },

    storage: {
      local: {
        async get(keys) {
          if (keys === null || keys === undefined) {
            return Object.fromEntries([...storage.entries()].map(([k, v]) => [k, clone(v)]));
          }
          const keyList = typeof keys === 'string'
            ? [keys]
            : Array.isArray(keys)
              ? keys
              : Object.keys(keys);
          const result = {};
          for (const key of keyList) {
            if (storage.has(key)) {
              result[key] = clone(storage.get(key));
            } else if (!Array.isArray(keys) && typeof keys === 'object') {
              result[key] = clone(keys[key]);
            }
          }
          return result;
        },
        async set(values) {
          if (failStorageSet || failStorageSetTimes > 0) {
            if (failStorageSetTimes > 0) failStorageSetTimes--;
            throw new Error('Simulated storage failure');
          }
          for (const [key, value] of Object.entries(values)) {
            storage.set(key, clone(value));
          }
        },
        async remove(keys) {
          const keyList = typeof keys === 'string' ? [keys] : keys;
          for (const key of keyList) storage.delete(key);
        },
        async clear() {
          storage.clear();
        },
      },
    },

    alarms: {
      async create(name, info) {
        alarms.set(name, { name, ...info });
      },
      async clear(name) {
        return alarms.delete(name);
      },
      async get(name) {
        return alarms.get(name);
      },
      async getAll() {
        return [...alarms.values()];
      },
      onAlarm: {
        addListener(fn) {
          alarmListeners.push(fn);
        },
      },
    },

    i18n: {
      getUILanguage() {
        return uiLocale === 'es' ? 'es-ES' : 'en-US';
      },
      getMessage(key, substitutions) {
        const entry = LOCALIZED_MESSAGES[uiLocale]?.[key];
        if (!entry) return '';
        let message = entry.message;
        const values = substitutions === undefined
          ? []
          : (Array.isArray(substitutions) ? substitutions : [substitutions]).map(String);
        if (entry.placeholders) {
          for (const [name, definition] of Object.entries(entry.placeholders)) {
            const match = String(definition.content || '').match(/^\$(\d+)$/);
            const replacement = match ? (values[Number(match[1]) - 1] ?? '') : String(definition.content || '');
            const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            message = message.replace(new RegExp(`\\$${escaped}\\$`, 'gi'), replacement);
          }
        }
        return message;
      },
    },

    permissions: {
      async contains(permissions) {
        const origins = permissions?.origins || [];
        return origins.every((origin) => grantedOrigins.has(origin));
      },
      async request(permissions) {
        requestedPermissions.push(clone(permissions));
        const origins = permissions?.origins || [];
        const added = origins.filter((origin) => !grantedOrigins.has(origin));
        for (const origin of origins) grantedOrigins.add(origin);
        if (added.length > 0) {
          await fake.__triggerPermissionsAdded({ origins: [...origins] });
        }
        return true;
      },
      async remove(permissions) {
        const origins = permissions?.origins || [];
        const removed = origins.filter((origin) => grantedOrigins.has(origin));
        for (const origin of origins) grantedOrigins.delete(origin);
        if (removed.length > 0) {
          await fake.__triggerPermissionsRemoved({ origins: removed });
        }
        return removed.length > 0;
      },
      onAdded: {
        addListener(fn) {
          permissionListeners.added.push(fn);
        },
      },
      onRemoved: {
        addListener(fn) {
          permissionListeners.removed.push(fn);
        },
      },
    },

    runtime: {
      onMessage: {
        addListener(fn) {
          runtimeListeners.message.push(fn);
        },
      },
      onStartup: {
        addListener(fn) {
          runtimeListeners.startup.push(fn);
        },
      },
      onInstalled: {
        addListener(fn) {
          runtimeListeners.installed.push(fn);
        },
      },
      getURL(path) {
        return `chrome-extension://fake/${path}`;
      },
      async sendMessage(message) {
        sentMessages.push(clone(message));
        return undefined;
      },
    },

    __resetListeners() {
      runtimeListeners.message.length = 0;
      runtimeListeners.startup.length = 0;
      runtimeListeners.installed.length = 0;
      alarmListeners.length = 0;
      permissionListeners.added.length = 0;
      permissionListeners.removed.length = 0;
    },

    async __triggerPermissionsAdded(permissions = { origins: ['http://*/*', 'https://*/*'] }) {
      for (const listener of [...permissionListeners.added]) {
        await listener(permissions);
      }
    },

    async __triggerPermissionsRemoved(permissions = { origins: ['http://*/*', 'https://*/*'] }) {
      for (const listener of [...permissionListeners.removed]) {
        await listener(permissions);
      }
    },

    __grantPermissions(origins = ['http://*/*', 'https://*/*']) {
      for (const origin of origins) grantedOrigins.add(origin);
    },

    __revokePermissions(origins = ['http://*/*', 'https://*/*']) {
      for (const origin of origins) grantedOrigins.delete(origin);
    },

    __setLocale(locale) {
      uiLocale = locale === 'es' ? 'es' : 'en';
    },

    async __dispatchMessage(message) {
      return new Promise((resolve, reject) => {
        let responded = false;
        let asyncResponse = false;
        const timeout = setTimeout(() => {
          if (!responded) reject(new Error(`No response for message ${message.action}`));
        }, 2000);
        const sendResponse = (response) => {
          if (responded) return;
          responded = true;
          clearTimeout(timeout);
          resolve(response);
        };
        try {
          for (const listener of [...runtimeListeners.message]) {
            const ret = listener(message, {}, sendResponse);
            if (ret === true) asyncResponse = true;
          }
        } catch (err) {
          clearTimeout(timeout);
          reject(err);
          return;
        }
        if (!asyncResponse && !responded) {
          clearTimeout(timeout);
          resolve(undefined);
        }
      });
    },

    async __triggerStartup() {
      for (const listener of [...runtimeListeners.startup]) {
        await listener();
      }
    },

    async __triggerInstalled() {
      for (const listener of [...runtimeListeners.installed]) {
        await listener();
      }
    },

    async __triggerAlarm(name = 'scrubScanResume') {
      const alarm = alarms.get(name) || { name };
      for (const listener of [...alarmListeners]) {
        await listener(alarm);
      }
    },

    __storageObject() {
      return Object.fromEntries([...storage.entries()].map(([k, v]) => [k, clone(v)]));
    },

    __bookmarks() {
      const out = [];
      function walk(node, path) {
        const nextPath = node.title ? [...path, node.title] : path;
        if (node.url !== undefined) {
          const parent = nodes.get(node.parentId);
          out.push({
            id: node.id,
            parentId: node.parentId,
            index: parent ? parent.children.indexOf(node) : 0,
            title: node.title,
            url: node.url,
            path: nextPath,
          });
        }
        if (node.children) {
          for (const child of node.children) walk(child, nextPath);
        }
      }
      for (const root of roots) walk(root, []);
      return out;
    },

    __findFolderByTitle(title) {
      for (const node of nodes.values()) {
        if (node.children && node.title === title) return toPublic(node);
      }
      return null;
    },
  };

  return fake;
}
