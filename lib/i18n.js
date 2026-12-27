// Small shared localization helper for the pages and the service worker.

export function normalizeLocale(locale) {
  const value = String(locale || 'en').toLowerCase();
  return value.startsWith('es') ? 'es' : 'en';
}

export function getLocale() {
  try {
    const raw = chrome.i18n?.getUILanguage?.() || chrome.i18n?.getLocale?.() || 'en';
    return normalizeLocale(raw);
  } catch {
    return 'en';
  }
}

export function t(key, substitutions) {
  try {
    const list = substitutions === undefined
      ? undefined
      : (Array.isArray(substitutions) ? substitutions : [substitutions]).map((value) => String(value));
    const message = chrome.i18n?.getMessage?.(key, list);
    return message || key;
  } catch {
    return key;
  }
}

export function formatNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value ?? '');
  try {
    return new Intl.NumberFormat(getLocale()).format(number);
  } catch {
    return String(number);
  }
}

export function formatDateTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(getLocale(), {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

// Fills every [data-i18n], [data-i18n-title] and [data-i18n-aria-label]
// element and sets the page language.
export function applyI18n(root = document) {
  const doc = root.ownerDocument || root;
  if (doc.documentElement) {
    doc.documentElement.lang = getLocale();
  }
  root.querySelectorAll('[data-i18n]').forEach((element) => {
    element.textContent = t(element.dataset.i18n);
  });
  root.querySelectorAll('[data-i18n-title]').forEach((element) => {
    element.setAttribute('title', t(element.dataset.i18nTitle));
  });
  root.querySelectorAll('[data-i18n-aria-label]').forEach((element) => {
    element.setAttribute('aria-label', t(element.dataset.i18nAriaLabel));
  });
}
