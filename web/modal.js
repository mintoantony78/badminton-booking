import { el } from '/app.js';
import { icon } from '/icons.js';

/**
 * An inline popup, on top of the page that opened it.
 *
 * Built on <dialog>, so the browser supplies what a hand-rolled overlay has to
 * reimplement badly: focus moves into the dialog and is trapped there, Escape
 * closes it, and the rest of the page goes inert to the mouse and to a screen
 * reader alike. `showModal()` is the whole reason — a plain fixed-position div
 * leaves the page behind it tabbable.
 *
 * The caller gets `{ node, close, setBody }`: an open dialog it can rewrite in
 * place (the player popup swaps its own body between details and history
 * without closing), and a close that resolves the caller's `onClose`.
 */
export function modal(title, { onClose } = {}) {
  const body = el('div', { class: 'modal-body' });
  const heading = el('h2', { class: 'modal-title' }, title);

  const dialog = el('dialog', { class: 'modal' },
    el('div', { class: 'modal-head' },
      heading,
      el('button', {
        class: 'modal-x', type: 'button', title: 'Close', 'aria-label': 'Close',
        onclick: () => close(),
      }, icon('xCircle'))),
    body);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    dialog.close();
    dialog.remove();
    onClose?.();
  };

  // Clicking the backdrop closes it. The dialog element's own box is what
  // receives the click when the backdrop is hit, so the target test is what
  // separates "outside" from a click on anything within.
  dialog.addEventListener('click', (event) => { if (event.target === dialog) close(); });
  // Escape fires `cancel`, which would close the element without unwinding the
  // rest of this — so it is routed through the same close.
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });

  document.body.append(dialog);
  dialog.showModal();

  return {
    node: dialog,
    close,
    setTitle: (text) => { heading.textContent = text; },
    setBody: (...children) => body.replaceChildren(...children.flat().filter((c) => c != null)),
  };
}

/**
 * A yes/no popup for something irreversible. Resolves true only if the
 * confirming button is pressed; Escape, the backdrop and Cancel all resolve
 * false, so a dismissed dialog is never read as consent.
 */
export function confirmModal(title, message, confirmLabel = 'Delete') {
  return new Promise((resolve) => {
    let answer = false;
    const dialog = modal(title, { onClose: () => resolve(answer) });
    dialog.setBody(
      el('p', {}, message),
      el('div', { class: 'modal-actions' },
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
        el('button', {
          type: 'button', class: 'danger',
          onclick: () => { answer = true; dialog.close(); },
        }, confirmLabel)));
  });
}
