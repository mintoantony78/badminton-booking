import { get, ApiError } from '/api.js';
import { el } from '/app.js';
import { icon } from '/icons.js';
import { day } from '/pages/history.js';
import { balanceClass, hoursText, METHOD_TEXT, pounds } from '/money.js';

const PRICING_TEXT = { FREE: 'Free session', NO_RATE: 'No rate set' };

const field = (label, control) =>
  el('label', { class: 'field' }, icon('calendar'), el('span', { class: 'field-label' }, label), control);

/** What a line is, in words, with its detail underneath. */
function description(line) {
  const note = line.note ? el('span', { class: 'statement-note' }, line.note) : null;
  if (line.type === 'SESSION') {
    const how = line.pricing === 'RATE' ? `${pounds(line.pencePerHour)} an hour` : PRICING_TEXT[line.pricing];
    return el('span', {}, `Session · ${line.venueName}`, el('span', { class: 'statement-note' }, how));
  }
  if (line.type === 'ITEM') return el('span', {}, line.label, note);
  return el('span', {}, `Payment · ${METHOD_TEXT[line.method] ?? line.method}`, note);
}

/** The amount as it moves the balance: a payment takes it down, so it reads as minus. */
const signed = (line) => (line.type === 'PAYMENT' ? -line.amountPence : line.amountPence);

// A statement line's date is a calendar date; noon UTC keeps `day` on it in London.
const lineDay = (date) => day(`${date}T12:00:00.000Z`);

/**
 * A paged statement with From/To dates and the totals above it, shared by the
 * player's Account page and the member popup's Account tab so the two cannot
 * drift. Both dates empty is the whole account; one date on its own asks for
 * the other rather than guessing (the API refuses it too).
 */
export function statementView({ url, actions, onTotals }) {
  const from = el('input', { type: 'date' });
  const to = el('input', { type: 'date' });
  const message = el('p', { class: 'muted' }, '');
  const summary = el('div', { class: 'summary' });
  const body = el('div', {}, el('p', { class: 'muted' }, 'Loading…'));

  let page = 1;
  let seq = 0;

  const step = (label, iconName, delta) => {
    const button = el('button', { type: 'button', title: label, 'aria-label': label }, icon(iconName));
    button.addEventListener('click', () => { page += delta; load(); });
    return button;
  };
  const prev = step('Previous page', 'chevronLeft', -1);
  const next = step('Next page', 'chevronRight', +1);
  const counter = el('span', { class: 'pagelabel' });
  const pager = el('div', { class: 'pager' }, prev, counter, next);
  pager.hidden = true;

  const tile = (label, value, cls = '') => el('div', { class: `tile ${cls}` },
    el('span', { class: 'tile-value' }, value),
    el('span', { class: 'tile-label' }, el('span', {}, label)));

  const table = (lines) => el('div', { class: 'table-scroll' }, el('table', {},
    el('thead', {}, el('tr', {},
      el('th', {}, 'Date'), el('th', {}, 'What'), el('th', {}, 'Hours'), el('th', {}, 'Amount'),
      actions ? el('th', {}, '') : null)),
    el('tbody', {}, lines.map((line) => el('tr', {},
      el('td', {}, lineDay(line.date)),
      el('td', {}, description(line)),
      el('td', {}, line.type === 'SESSION' ? hoursText(line.hours) : ''),
      el('td', { class: balanceClass(signed(line)) }, pounds(signed(line))),
      actions ? el('td', {}, ...(line.type === 'SESSION' ? [] : actions(line))) : null)))));

  async function load() {
    const mine = ++seq;
    message.className = 'muted';
    message.textContent = '';
    const range = from.value && to.value ? `&from=${from.value}&to=${to.value}` : '';
    try {
      const answer = await get(url(`?page=${page}${range}`));
      if (mine !== seq) return; // a newer request has been issued; its answer wins
      page = answer.page;
      // With a range, the tiles under the balance describe the range alone.
      const part = answer.range ?? answer;
      summary.replaceChildren(
        tile('Balance', pounds(answer.balancePence), balanceClass(answer.balancePence)),
        tile(answer.range ? 'Hours in range' : 'Hours played', hoursText(part.hours)),
        tile('Sessions', pounds(part.sessionPence)),
        tile('Items', pounds(part.itemPence)),
        tile('Paid', pounds(part.paymentPence)));
      body.replaceChildren(answer.lines.length === 0
        ? el('p', { class: 'muted' }, answer.range ? 'Nothing in this date range.' : 'Nothing on this account yet.')
        : table(answer.lines));
      counter.textContent = `Page ${answer.page} of ${answer.pageCount} · ${answer.total} line${answer.total === 1 ? '' : 's'}`;
      prev.disabled = answer.page <= 1;
      next.disabled = answer.page >= answer.pageCount;
      pager.hidden = answer.total === 0;
      prev.hidden = next.hidden = answer.pageCount <= 1;
      onTotals?.(answer);
    } catch (e) {
      if (mine !== seq) return;
      message.className = 'error';
      message.textContent = e instanceof ApiError ? e.detail : String(e);
    }
  }

  // A new range is a new list, so it starts at its first page.
  const reload = () => { page = 1; return load(); };
  const onDates = () => {
    if (Boolean(from.value) !== Boolean(to.value)) {
      message.className = 'muted';
      message.textContent = 'Choose both dates, or clear both for the whole account.';
      return;
    }
    reload();
  };
  from.addEventListener('change', onDates);
  to.addEventListener('change', onDates);

  return {
    nodes: [el('div', { class: 'filters' }, field('From', from), field('To', to)), message, summary, body, pager],
    load,
    reload,
  };
}
