import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FOCUSABLE_SELECTOR,
  getFocusableElements,
  restoreFocus,
  handleDialogKeydown,
} from '../lib/a11y.js';

function makeElement(name) {
  const element = {
    name,
    disabled: false,
    hidden: false,
    focused: 0,
    focus() {
      this.focused += 1;
    },
    getAttribute(attr) {
      return attr === 'aria-hidden' ? this.ariaHidden : null;
    },
  };
  return element;
}

function makeDialog(children) {
  return {
    querySelectorAll(selector) {
      assert.equal(selector, FOCUSABLE_SELECTOR);
      return children;
    },
    contains(element) {
      return children.includes(element);
    },
  };
}

test('getFocusableElements skips disabled, hidden and aria-hidden elements', () => {
  const ok = makeElement('ok');
  const disabled = makeElement('disabled');
  disabled.disabled = true;
  const hidden = makeElement('hidden');
  hidden.hidden = true;
  const ariaHidden = makeElement('ariaHidden');
  ariaHidden.ariaHidden = 'true';

  const dialog = makeDialog([ok, disabled, hidden, ariaHidden]);
  assert.deepEqual(getFocusableElements(dialog), [ok]);
  assert.deepEqual(getFocusableElements(null), []);
});

test('handleDialogKeydown closes the dialog with Escape and prevents default', () => {
  const dialog = makeDialog([makeElement('cancel'), makeElement('ok')]);
  let closed = 0;
  let prevented = 0;
  handleDialogKeydown(
    { key: 'Escape', preventDefault() { prevented += 1; } },
    dialog,
    () => { closed += 1; }
  );
  assert.equal(closed, 1);
  assert.equal(prevented, 1);

  handleDialogKeydown(
    { key: 'Enter', preventDefault() { prevented += 1; } },
    dialog,
    () => { closed += 1; }
  );
  assert.equal(closed, 1);
  assert.equal(prevented, 1);
});

test('handleDialogKeydown traps Tab inside the dialog and wraps both directions', () => {
  const first = makeElement('cancel');
  const last = makeElement('ok');
  const dialog = makeDialog([first, last]);

  let prevented = 0;
  const event = (shiftKey) => ({
    key: 'Tab',
    shiftKey,
    preventDefault() { prevented += 1; },
  });

  handleDialogKeydown(event(false), dialog, null, last);
  assert.equal(first.focused, 1);
  assert.equal(prevented, 1);

  handleDialogKeydown(event(true), dialog, null, first);
  assert.equal(last.focused, 1);
  assert.equal(prevented, 2);

  // Focus outside the dialog is pulled back inside.
  handleDialogKeydown(event(false), dialog, null, makeElement('outside'));
  assert.equal(first.focused, 2);
  assert.equal(prevented, 3);

  // Middle elements keep the browser default tab order.
  const middle = makeElement('middle');
  const three = makeDialog([first, middle, last]);
  handleDialogKeydown(event(false), three, null, middle);
  assert.equal(prevented, 3);
});

test('restoreFocus returns focus only to enabled, attached elements', () => {
  const button = makeElement('trigger');
  assert.equal(restoreFocus(button), true);
  assert.equal(button.focused, 1);

  const disabled = makeElement('disabled');
  disabled.disabled = true;
  assert.equal(restoreFocus(disabled), false);
  assert.equal(disabled.focused, 0);

  const detached = makeElement('detached');
  detached.isConnected = false;
  assert.equal(restoreFocus(detached), false);
  assert.equal(restoreFocus(null), false);
});
