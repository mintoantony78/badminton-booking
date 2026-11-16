import { useEffect, useState } from 'react';
import { ApiError } from '../lib/api.js';
import { useSession } from '../session.jsx';
import { toast } from './Toasts.jsx';
import { Icon } from './Icon.jsx';

/** A labelled control in a filter bar: the icon names it, the word disambiguates. */
export function FilterField({ icon, label, children }) {
  return (
    <label className="field">
      <Icon name={icon} />
      {label ? <span className="field-label">{label}</span> : null}
      {children}
    </label>
  );
}

/** A labelled control in a form. */
export function FormField({ label, children }) {
  return (
    <label className="form-field">
      <span className="form-label">{label}</span>
      {children}
    </label>
  );
}

/** A status line: `{ cls: 'muted' | 'error', text }`, or nothing. */
export function Message({ value }) {
  return <p className={value?.cls ?? 'muted'}>{value?.text ?? ''}</p>;
}

export function Tile({ value, label, className = '', icon }) {
  return (
    <div className={`tile ${className}`.trim()}>
      <span className="tile-value">{value}</span>
      <span className="tile-label">{icon ? <Icon name={icon} /> : null}<span>{label}</span></span>
    </div>
  );
}

/**
 * Previous / "Page n of m · total things" / next. Hidden entirely when there
 * is nothing; one page of results keeps the count but loses the arrows.
 */
export function Pager({ page, pageCount, total, noun, onPage }) {
  if (total === 0) return null;
  const many = pageCount > 1;
  return (
    <div className="pager">
      {many && (
        <button type="button" title="Previous page" aria-label="Previous page"
          disabled={page <= 1} onClick={() => onPage(page - 1)}>
          <Icon name="chevronLeft" />
        </button>
      )}
      <span className="pagelabel">{`Page ${page} of ${pageCount} · ${total} ${noun}${total === 1 ? '' : 's'}`}</span>
      {many && (
        <button type="button" title="Next page" aria-label="Next page"
          disabled={page >= pageCount} onClick={() => onPage(page + 1)}>
          <Icon name="chevronRight" />
        </button>
      )}
    </div>
  );
}

/**
 * A button that shows a spinner and its in-flight label while `onAction` runs,
 * and cannot be pressed twice meanwhile: two POSTs to /book would race, and
 * the loser would come back as a 409 the person never caused.
 */
export function BusyButton({ icon, label, busyLabel, onAction, className, type = 'button' }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type={type} className={className} disabled={busy}
      onClick={async (event) => {
        event.stopPropagation();
        setBusy(true);
        try { await onAction(); } finally { setBusy(false); }
      }}
    >
      {busy
        ? <><Icon name="spinner" className="icon-spin" /><span>{busyLabel}</span></>
        : <><Icon name={icon} /><span>{label}</span></>}
    </button>
  );
}

/**
 * The one screen that must never depend on the API being up. A 401 is a
 * session that expired, not an outage, and is reported as being signed out
 * instead (see Gate).
 */
export function UnreachableCard({ error, onRetry }) {
  const detail = error instanceof ApiError
    ? `The API answered ${error.status}: ${error.detail}`
    : `The request never completed: ${error?.message ?? String(error)}`;
  return (
    <div className="card">
      <h2>Cannot reach the API</h2>
      <p className="error">{detail}</p>
      <p className="muted">
        In this local demo that almost always means the API server has stopped. Restart it with
        {' '}<code>npm run dev</code> in the api/ folder, then retry.
      </p>
      <button type="button" onClick={onRetry}>Retry</button>
    </div>
  );
}

/**
 * Renders a page once its data has arrived: "Loading…" until then, the
 * unreachable card if the first load failed, the sign-in page if the session
 * has expired. A failed *reload* keeps the page on screen and says why in a
 * toast, rather than throwing away everything the admin was looking at.
 */
export function Gate({ state, children }) {
  const { signedOut } = useSession();
  const { data, error, reload } = state;
  const unauthorised = error instanceof ApiError && error.status === 401;

  useEffect(() => {
    if (unauthorised) signedOut();
    else if (error && data !== undefined) toast(error instanceof ApiError ? error.detail : String(error), 'error');
  }, [error]);

  if (unauthorised) return null;
  if (data === undefined) {
    return error ? <UnreachableCard error={error} onRetry={reload} /> : <p className="muted">Loading…</p>;
  }
  return children(data, reload);
}
