import { get, ApiError } from '/api.js';
import { el } from '/app.js';
import { icon, OUTCOME_ICON } from '/icons.js';

// The API sends codes, not sentences, so the wording lives here and can change
// without touching a route.
export const OUTCOME_TEXT = {
  PLAYED: 'Played',
  NOT_PROMOTED: 'Not promoted',
  WITHDREW: 'Withdrew',
  REMOVED: 'Removed by admin',
  SLOT_CANCELLED: 'Slot cancelled',
};

export const day = (iso) => new Date(iso).toLocaleDateString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
});

// A calendar date's London-local YYYY-MM-DD, the same approach slots.js uses
// for its week arithmetic — one date regime for the whole app rather than a
// second one computed in UTC that drifts a day off London during the first
// hour of BST.
const londonDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
});

export const isoDay = (date) => londonDay.format(date);

// n days before today in London, found by calendar arithmetic on the date
// string (as slots.js's addDays does), never by subtracting milliseconds from
// an instant — that would reintroduce the DST drift this replaces.
export function daysAgo(n) {
  const [y, m, d] = isoDay(new Date()).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  t.setUTCDate(t.getUTCDate() - n);
  return t.toISOString().slice(0, 10);
}

// The four columns every history table shows. Both pages use these as-is;
// the admin page splices in its own Player column as the second entry via
// [historyColumns[0], playerColumn, ...historyColumns.slice(1)] rather than
// mutating this array.
/**
 * The outcome cell: an icon, then the word. The icon is a third channel
 * alongside the colour and the wording, never a replacement for either — an
 * unknown code still renders its raw value with no icon rather than vanishing.
 */
function outcomeCell(r) {
  const text = OUTCOME_TEXT[r.outcome] ?? r.outcome;
  return el('span', { class: `outcome outcome-${r.outcome}` },
    icon(OUTCOME_ICON[r.outcome]), el('span', {}, text));
}

export const historyColumns = [
  { label: 'Date', cell: (r) => day(r.startsAt) },
  { label: 'Venue', cell: (r) => r.venueName },
  { label: 'Outcome', cell: outcomeCell },
  { label: 'Court', cell: (r) => (r.court == null ? '—' : String(r.court)) },
];

export function historyTable(rows, columns) {
  if (rows.length === 0) {
    return el('p', { class: 'muted' }, 'Nothing in this date range.');
  }
  // Wrapped so a table too wide for a phone scrolls sideways within its own
  // card instead of the page — the page itself never scrolls horizontally.
  return el('div', { class: 'table-scroll' }, el('table', {},
    el('thead', {}, el('tr', {}, columns.map((c) => el('th', {}, c.label)))),
    el('tbody', {}, rows.map((r) => el('tr', {}, columns.map((c) => el('td', {}, c.cell(r))))))));
}

/**
 * The load cycle both history pages repeat, factored out so it cannot
 * diverge between them again: a sequence token so a stale response (success
 * or failure) never overwrites a fresher one, a `loaded` flag so a failed
 * *first* load clears the "Loading…" placeholder instead of leaving it
 * beside the error, and — once something has rendered — a later failure
 * leaves that render on screen rather than blanking it.
 *
 * `url` is called fresh on every load so it can read the current value of
 * whatever controls (date range, player filter, page) the page supplies.
 *
 * `onLoad` receives the whole response body — the rows have already been
 * rendered by then, so it is for whatever else the body carries: the paging
 * counters, in the player's case. It runs only for the response that won the
 * sequence check, so a stale page count can never overwrite a fresh one.
 */
export function createHistoryLoader({ url, columns, body, message, onLoad }) {
  let seq = 0;
  let loaded = false;

  return async () => {
    const mine = ++seq;
    message.className = 'muted';
    message.textContent = '';
    try {
      const answer = await get(url());
      if (mine !== seq) return; // a newer request has been issued since; its answer wins
      body.replaceChildren(historyTable(answer.rows, columns));
      loaded = true;
      onLoad?.(answer);
    } catch (e) {
      if (mine !== seq) return; // likewise: a stale failure must not clobber a fresh view
      // A 400 here is the range validation talking, and the message names the
      // problem — show it rather than blanking the table.
      message.className = 'error';
      message.textContent = e instanceof ApiError ? e.detail : String(e);
      if (!loaded) body.replaceChildren();
    }
  };
}

export async function historyPage() {
  const from = el('input', { type: 'date', value: daysAgo(365) });
  const to = el('input', { type: 'date', value: isoDay(new Date()) });
  const body = el('div', {}, el('p', { class: 'muted' }, 'Loading…'));
  const message = el('p', { class: 'muted' }, '');

  // The page the server last served, not the one last clicked: the server
  // clamps a page past the end (narrowing the dates shrinks the list under
  // you), and the arrows must step from where you actually landed.
  let page = 1;

  const step = (label, iconName, delta) => {
    const button = el('button', { type: 'button', title: label, 'aria-label': label },
      icon(iconName));
    button.addEventListener('click', () => { page += delta; load(); });
    return button;
  };
  const prev = step('Previous page', 'chevronLeft', -1);
  const next = step('Next page', 'chevronRight', +1);
  const counter = el('span', { class: 'pagelabel' });
  const pager = el('div', { class: 'pager' }, prev, counter, next);

  const load = createHistoryLoader({
    url: () => `/me/history?from=${from.value}&to=${to.value}&page=${page}`,
    columns: historyColumns,
    body,
    message,
    onLoad: (answer) => {
      page = answer.page;
      counter.textContent = `Page ${answer.page} of ${answer.pageCount}`
        + ` · ${answer.total} booking${answer.total === 1 ? '' : 's'}`;
      prev.disabled = answer.page <= 1;
      next.disabled = answer.page >= answer.pageCount;
      // One page of results needs no controls, but the count is still worth
      // saying, so only the arrows go away.
      pager.hidden = answer.total === 0;
      prev.hidden = next.hidden = answer.pageCount <= 1;
    },
  });

  // A new date range is a new list; resuming it at page 4 would show a
  // fragment of it for no reason anyone chose.
  const reload = () => { page = 1; load(); };
  from.addEventListener('change', reload);
  to.addEventListener('change', reload);
  pager.hidden = true;
  await load();

  // Keeps its panel: a data table with nothing behind it floats awkwardly on
  // the background. The slot list drops its panel because its cards are their
  // own surfaces; a table is not.
  return el('div', { class: 'panel' },
    el('h2', { class: 'h-icon' }, icon('history'), el('span', {}, 'Your history')),
    el('p', { class: 'muted' }, 'Every slot you booked, including ones you withdrew from.'),
    // The word stays beside the icon: From and To take the same calendar
    // glyph, so the icon alone could not tell them apart.
    el('div', { class: 'filters' },
      el('label', { class: 'field' }, icon('calendar'), el('span', { class: 'field-label' }, 'From'), from),
      el('label', { class: 'field' }, icon('calendar'), el('span', { class: 'field-label' }, 'To'), to)),
    message,
    body,
    // Below the table: you page after reading it, not before.
    pager);
}
