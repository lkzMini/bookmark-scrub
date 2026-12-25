// Helpers to load background.js against a fake chrome API.

let importCounter = 0;

export function setOnline(online) {
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: online },
    configurable: true,
    writable: true,
  });
}

export async function loadBackground(fakeChrome, options = {}) {
  globalThis.chrome = fakeChrome;
  if (options.fetch) globalThis.fetch = options.fetch;
  if (options.online !== undefined) setOnline(options.online);
  fakeChrome.__resetListeners();
  importCounter += 1;
  const base = new URL('../background.js', import.meta.url).href;
  return import(`${base}?instance=${importCounter}`);
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
