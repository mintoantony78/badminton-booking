import { get } from '/api.js';
import { el } from '/app.js';
import { icon } from '/icons.js';
import { memberPicker } from '/member-picker.js';
import { historyColumns, isoDay, daysAgo, createHistoryLoader } from '/pages/history.js';

export async function adminHistoryPage() {
  const { players } = await get('/manage/players');

  const from = el('input', { type: 'date', value: daysAgo(30) });
  const to = el('input', { type: 'date', value: isoDay(new Date()) });

  // An empty box is "All players"; the placeholder says so.
  const who = memberPicker({
    members: [...players].sort((a, b) => a.name.localeCompare(b.name)),
    placeholder: 'All players',
  });

  const body = el('div', {}, el('p', { class: 'muted' }, 'Loading…'));
  const message = el('p', { class: 'muted' }, '');

  // Same four columns as the player-facing page, with Player spliced in as
  // the second column — a copy, so the shared array is never mutated.
  const columns = [
    historyColumns[0],
    { label: 'Player', cell: (r) => r.playerName },
    ...historyColumns.slice(1),
  ];

  // Three controls (from, to, who) can each fire a load before the previous one
  // resolves; the shared loader's sequence token keeps a stale response —
  // success or failure — from overwriting a fresher one that already landed.
  const load = createHistoryLoader({
    url: () => {
      const player = who.value ? `&playerId=${encodeURIComponent(who.value)}` : '';
      return `/manage/history?from=${from.value}&to=${to.value}${player}`;
    },
    columns,
    body,
    message,
  });

  for (const control of [from, to, who]) control.addEventListener('change', load);
  await load();

  return el('section', { class: 'card' },
    el('h2', { class: 'h-icon' }, icon('history'), el('span', {}, 'Club history')),
    el('p', { class: 'muted' }, 'Every booking, including withdrawals and removals. Read-only.'),
    // From and To share the calendar glyph, so each keeps its word; the player
    // filter's icon is unambiguous on its own but keeps a label for symmetry.
    el('div', { class: 'filters' },
      el('label', { class: 'field' }, icon('calendar'), el('span', { class: 'field-label' }, 'From'), from),
      el('label', { class: 'field' }, icon('calendar'), el('span', { class: 'field-label' }, 'To'), to),
      el('label', { class: 'field' }, icon('users'), who)),
    message,
    body);
}
