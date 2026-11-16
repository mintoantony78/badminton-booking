/**
 * Transient notifications.
 *
 * A booking now happens without leaving the list, so the page no longer
 * changes to prove that something happened — the toast is what reports it.
 * The card's own pill still carries the durable state; this only announces the
 * transition, which is why it is safe to let it disappear.
 *
 * One live region, created on first use and reused: screen readers only
 * announce additions to a region that was already in the document, so a region
 * created at the same moment as its message tends to be missed entirely.
 */

import { icon } from '/icons.js';

const KIND = {
  success: { iconName: 'checkCircle', ms: 4000 },
  error: { iconName: 'alertCircle', ms: 7000 },
  info: { iconName: 'clock', ms: 4000 },
};

let host = null;

function hostEl() {
  // `isConnected` rather than a plain null check: app.js replaces the contents
  // of <main>, and a future change that clears <body> would otherwise leave us
  // appending messages to a detached node that nobody can see.
  if (host?.isConnected) return host;
  host = document.createElement('div');
  host.className = 'toasts';
  host.setAttribute('role', 'status');
  host.setAttribute('aria-live', 'polite');
  document.body.append(host);
  return host;
}

/**
 * Show a message. `kind` is 'success' | 'error' | 'info'; an unknown kind is
 * treated as info rather than throwing, because a toast is never important
 * enough to break the action that raised it.
 *
 * Errors linger longer than successes: a success confirms what you just did
 * and the pill beside it says the same thing, while an error is the only place
 * the reason appears. Clicking any toast dismisses it early.
 */
export function toast(text, kind = 'info') {
  const { iconName, ms } = KIND[kind] ?? KIND.info;

  const node = document.createElement('div');
  node.className = `toast toast-${KIND[kind] ? kind : 'info'}`;
  const glyph = icon(iconName);
  if (glyph) node.append(glyph);
  const label = document.createElement('span');
  label.textContent = text;
  node.append(label);

  let timer = 0;
  const close = () => {
    clearTimeout(timer);
    node.classList.add('toast-out');
    // Remove on the transition rather than on a second timer, so a browser
    // that skips the animation (prefers-reduced-motion) still cleans up.
    node.addEventListener('transitionend', () => node.remove(), { once: true });
    setTimeout(() => node.remove(), 400);
  };

  node.addEventListener('click', close);
  hostEl().append(node);
  timer = setTimeout(close, ms);
  return close;
}
