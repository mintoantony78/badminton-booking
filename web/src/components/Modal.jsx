import { useEffect, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon.jsx';

/**
 * A popup on top of the page that opened it, built on <dialog> so the browser
 * supplies what a hand-rolled overlay reimplements badly: focus moves into it
 * and is trapped there, and the page behind goes inert to the mouse and to a
 * screen reader alike. Render it to open it; stop rendering it to close it.
 * Escape, the ✕ and a click on the backdrop all call `onClose`.
 */
export function Modal({ title, onClose, children }) {
  const ref = useRef(null);

  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => { if (dialog.open) dialog.close(); };
  }, []);

  return createPortal(
    <dialog
      ref={ref}
      className="modal"
      // The dialog's own box receives a click on the backdrop, so the target
      // test is what separates "outside" from a click on anything within.
      onClick={(event) => { if (event.target === ref.current) onClose(); }}
      // Escape fires `cancel`, which would close the element behind React's back.
      onCancel={(event) => { event.preventDefault(); onClose(); }}
    >
      <div className="modal-head">
        <h2 className="modal-title">{title}</h2>
        <button className="modal-x" type="button" title="Close" aria-label="Close" onClick={onClose}>
          <Icon name="xCircle" />
        </button>
      </div>
      <div className="modal-body">{children}</div>
    </dialog>,
    document.body,
  );
}

// ---------- confirm ----------

let pending = null;
const listeners = new Set();
const emit = () => { for (const l of listeners) l(); };
const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
let nextId = 0;

/**
 * A yes/no popup for something irreversible. Resolves true only if the
 * confirming button is pressed; Escape, the backdrop and Cancel all resolve
 * false, so a dismissed dialog is never read as consent.
 */
export function confirmModal(title, message, confirmLabel = 'Delete') {
  return new Promise((resolve) => {
    pending?.resolve(false);
    pending = { id: ++nextId, title, message, confirmLabel, resolve };
    emit();
  });
}

/** Mounted once for the whole app; draws whichever confirmation is pending. */
export function ConfirmHost() {
  const current = useSyncExternalStore(subscribe, () => pending);
  if (!current) return null;

  const finish = (answer) => {
    pending = null;
    emit();
    current.resolve(answer);
  };

  return (
    <Modal key={current.id} title={current.title} onClose={() => finish(false)}>
      <p>{current.message}</p>
      <div className="modal-actions">
        <button type="button" onClick={() => finish(false)}>Cancel</button>
        <button type="button" className="danger" onClick={() => finish(true)}>{current.confirmLabel}</button>
      </div>
    </Modal>
  );
}
