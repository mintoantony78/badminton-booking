import { useSyncExternalStore } from 'react';
import { Icon } from './Icon.jsx';

/**
 * Transient notifications. A booking happens without leaving the list, so the
 * toast is what reports it; the card's own pill carries the durable state.
 *
 * `toast()` can be called from anywhere — an event handler, a promise — and
 * <Toasts/>, mounted once for the whole app, renders the queue. Its live
 * region is in the document from the start, which is what makes screen
 * readers announce what is added to it later.
 */

const KIND = {
  success: { icon: 'checkCircle', ms: 4000 },
  error: { icon: 'alertCircle', ms: 7000 },
  info: { icon: 'clock', ms: 4000 },
};

let items = [];
let nextId = 0;
const listeners = new Set();
const emit = () => { for (const l of listeners) l(); };
const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };

function dismiss(id) {
  if (!items.some((t) => t.id === id && !t.leaving)) return;
  items = items.map((t) => (t.id === id ? { ...t, leaving: true } : t));
  emit();
  // Long enough for the fade-out transition; reduced motion just removes it sooner.
  setTimeout(() => { items = items.filter((t) => t.id !== id); emit(); }, 400);
}

/**
 * `kind` is 'success' | 'error' | 'info'. Errors linger longer: a success
 * confirms what the pill beside it already says, while an error is the only
 * place the reason appears.
 */
export function toast(text, kind = 'info') {
  const k = KIND[kind] ? kind : 'info';
  const id = ++nextId;
  items = [...items, { id, text, kind: k, leaving: false }];
  emit();
  setTimeout(() => dismiss(id), KIND[k].ms);
}

export function Toasts() {
  const list = useSyncExternalStore(subscribe, () => items);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div
          key={t.id}
          className={`toast toast-${t.kind}${t.leaving ? ' toast-out' : ''}`}
          onClick={() => dismiss(t.id)}
        >
          <Icon name={KIND[t.kind].icon} />
          <span>{t.text}</span>
        </div>
      ))}
    </div>
  );
}
