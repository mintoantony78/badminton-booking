import { day } from '../lib/dates.js';
import { Icon, OUTCOME_ICON } from './Icon.jsx';

// The API sends codes, not sentences, so the wording lives here.
export const OUTCOME_TEXT = {
  PLAYED: 'Played',
  NOT_PROMOTED: 'Not promoted',
  WITHDREW: 'Withdrew',
  REMOVED: 'Removed by admin',
  SLOT_CANCELLED: 'Slot cancelled',
};

/**
 * The outcome cell: an icon, then the word. The icon is a third channel
 * alongside the colour and the wording, never a replacement for either — an
 * unknown code still renders its raw value.
 */
function Outcome({ code }) {
  return (
    <span className={`outcome outcome-${code}`}>
      <Icon name={OUTCOME_ICON[code]} />
      <span>{OUTCOME_TEXT[code] ?? code}</span>
    </span>
  );
}

/** The four columns every history table shows; the admin's adds Player second. */
export const historyColumns = [
  { label: 'Date', cell: (r) => day(r.startsAt) },
  { label: 'Venue', cell: (r) => r.venueName },
  { label: 'Outcome', cell: (r) => <Outcome code={r.outcome} /> },
  { label: 'Court', cell: (r) => (r.court == null ? '—' : String(r.court)) },
];

export function HistoryTable({ rows, columns = historyColumns }) {
  if (rows.length === 0) return <p className="muted">Nothing in this date range.</p>;
  // Wrapped so a table too wide for a phone scrolls within its own card.
  return (
    <div className="table-scroll">
      <table>
        <thead><tr>{columns.map((c) => <th key={c.label}>{c.label}</th>)}</tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={`${r.slotId}-${r.playerId ?? ''}-${r.bookedAt}-${i}`}>
              {columns.map((c) => <td key={c.label}>{c.cell(r)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
