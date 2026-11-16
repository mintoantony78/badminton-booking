import { useEffect, useState } from 'react';
import { failed, get } from '../lib/api.js';
import { dateText } from '../lib/dates.js';
import { balanceClass, hoursText, METHOD_TEXT, pounds } from '../lib/money.js';
import { FilterField, Message, Pager, Tile } from './common.jsx';

const PRICING_TEXT = { FREE: 'Free session', NO_RATE: 'No rate set' };

/** What a line is, in words, with its detail underneath. */
function Description({ line }) {
  const note = line.note ? <span className="statement-note">{line.note}</span> : null;
  if (line.type === 'SESSION') {
    const how = line.pricing === 'RATE' ? `${pounds(line.pencePerHour)} an hour` : PRICING_TEXT[line.pricing];
    return <span>{`Session · ${line.venueName}`}<span className="statement-note">{how}</span></span>;
  }
  if (line.type === 'ITEM') return <span>{line.label}{note}</span>;
  return <span>{`Payment · ${METHOD_TEXT[line.method] ?? line.method}`}{note}</span>;
}

/** The amount as it moves the balance: a payment takes it down, so it reads as minus. */
const signed = (line) => (line.type === 'PAYMENT' ? -line.amountPence : line.amountPence);

/**
 * A paged statement with From/To dates and the totals above it, shared by the
 * member's Account page and the member popup's Account tab so the two cannot
 * drift. Both dates empty is the whole account; one date on its own asks for
 * the other rather than guessing (the API refuses it too).
 *
 * `actions(line)` adds a column of buttons to item and payment rows;
 * `refreshKey` reloads the current page when it changes.
 */
export function Statement({ url, actions, onTotals, refreshKey = 0 }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [answer, setAnswer] = useState(null);
  const [message, setMessage] = useState(null);
  const half = Boolean(from) !== Boolean(to);

  useEffect(() => {
    if (half) {
      setMessage({ cls: 'muted', text: 'Choose both dates, or clear both for the whole account.' });
      return undefined;
    }
    let live = true;
    setMessage(null);
    const range = from && to ? `&from=${from}&to=${to}` : '';
    get(url(`?page=${page}${range}`)).then(
      (result) => {
        if (!live) return;
        setAnswer(result);
        // The server clamps a page past the end; step on from where it landed.
        if (result.page !== page) setPage(result.page);
        onTotals?.(result);
      },
      (e) => { if (live) setMessage({ cls: 'error', text: failed(e) }); },
    );
    return () => { live = false; };
  }, [from, to, page, refreshKey, half]);

  // A new range is a new list, so it starts at its first page.
  const changeDate = (set) => (event) => { set(event.target.value); setPage(1); };
  // With a range, the tiles under the balance describe the range alone.
  const part = answer?.range ?? answer;

  return (
    <>
      <div className="filters">
        <FilterField icon="calendar" label="From"><input type="date" value={from} onChange={changeDate(setFrom)} /></FilterField>
        <FilterField icon="calendar" label="To"><input type="date" value={to} onChange={changeDate(setTo)} /></FilterField>
      </div>
      <Message value={message} />
      <div className="summary">
        {answer && (
          <>
            <Tile label="Balance" value={pounds(answer.balancePence)} className={balanceClass(answer.balancePence)} />
            <Tile label={answer.range ? 'Hours in range' : 'Hours played'} value={hoursText(part.hours)} />
            <Tile label="Sessions" value={pounds(part.sessionPence)} />
            <Tile label="Items" value={pounds(part.itemPence)} />
            <Tile label="Paid" value={pounds(part.paymentPence)} />
          </>
        )}
      </div>
      <div>
        {answer === null && message?.cls !== 'error' && <p className="muted">Loading…</p>}
        {answer && answer.lines.length === 0 && (
          <p className="muted">{answer.range ? 'Nothing in this date range.' : 'Nothing on this account yet.'}</p>
        )}
        {answer && answer.lines.length > 0 && (
          <div className="table-scroll">
            <table>
              <thead>
                <tr><th>Date</th><th>What</th><th>Hours</th><th>Amount</th>{actions && <th />}</tr>
              </thead>
              <tbody>
                {answer.lines.map((line, i) => (
                  <tr key={line.id ?? `${line.slotId}-${i}`}>
                    <td>{dateText(line.date)}</td>
                    <td><Description line={line} /></td>
                    <td>{line.type === 'SESSION' ? hoursText(line.hours) : ''}</td>
                    <td className={balanceClass(signed(line))}>{pounds(signed(line))}</td>
                    {actions && <td>{line.type === 'SESSION' ? null : actions(line)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {answer && (
        <Pager page={answer.page} pageCount={answer.pageCount} total={answer.total} noun="line" onPage={setPage} />
      )}
    </>
  );
}
