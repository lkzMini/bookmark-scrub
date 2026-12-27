// Small keyboard and focus helpers shared by the dialog UI.

export const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export function getFocusableElements(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter((element) => {
    if (!element || element.disabled || element.hidden) return false;
    return element.getAttribute?.('aria-hidden') !== 'true';
  });
}

export function restoreFocus(element) {
  if (!element || typeof element.focus !== 'function') return false;
  if (element.disabled || element.isConnected === false) return false;
  element.focus();
  return true;
}

// Keeps Tab inside an open dialog and closes it with Escape.
export function handleDialogKeydown(event, dialog, onClose, activeElement) {
  if (!event || !dialog) return;
  if (event.key === 'Escape') {
    if (typeof event.preventDefault === 'function') event.preventDefault();
    onClose?.();
    return;
  }
  if (event.key !== 'Tab') return;

  const focusable = getFocusableElements(dialog);
  if (focusable.length === 0) {
    if (typeof event.preventDefault === 'function') event.preventDefault();
    return;
  }

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = activeElement ?? (typeof document !== 'undefined' ? document.activeElement : null);
  const outside = typeof dialog.contains === 'function' ? !dialog.contains(active) : false;

  if (event.shiftKey) {
    if (active === first || outside) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      last.focus();
    }
  } else if (active === last || outside) {
    if (typeof event.preventDefault === 'function') event.preventDefault();
    first.focus();
  }
}
