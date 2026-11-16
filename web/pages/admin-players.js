import { get, post, patch, del, ApiError } from '/api.js';
import { el, whoami } from '/app.js';
import { icon, OUTCOME_ICON } from '/icons.js';
import { toast } from '/toast.js';
import { modal, confirmModal } from '/modal.js';
import { day, daysAgo, isoDay, historyColumns, historyTable } from '/pages/history.js';
import { balanceClass, hoursText, METHOD_TEXT, parsePounds, pounds } from '/money.js';
import { statementView } from '/pages/statement.js';

const PAGE_SIZE = 25;

const STATUS_TEXT = {
  PENDING: 'Pending',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  DEACTIVATED: 'Deactivated',
};

const failed = (e) => (e instanceof ApiError ? e.detail : String(e));

/**
 * The five outcomes, in the order the summary reads them out, with the short
 * label a tile uses — "Removed by admin" is right in a table cell and two lines
 * too many in a box six across.
 */
const OUTCOMES = [
  ['PLAYED', 'Played'],
  ['NOT_PROMOTED', 'Not promoted'],
  ['WITHDREW', 'Withdrew'],
  ['REMOVED', 'Removed'],
  ['SLOT_CANCELLED', 'Cancelled'],
];

function field(label, control) {
  return el('label', { class: 'form-field' }, el('span', { class: 'form-label' }, label), control);
}

/**
 * One member's record, over a date range, with the totals first.
 *
 * The counts are taken from the rows themselves rather than asked for
 * separately: the club history route answers a date range in full, so a second
 * endpoint for the same numbers could only disagree with the table under it.
 */
function historyView(player, message) {
  const from = el('input', { type: 'date', value: daysAgo(365) });
  const to = el('input', { type: 'date', value: isoDay(new Date()) });
  const summary = el('div', { class: 'summary' });
  const body = el('div', { class: 'modal-scroll' }, el('p', { class: 'muted' }, 'Loading…'));

  const tile = (label, value, kind) => el('div', { class: `tile${kind ? ` tile-${kind}` : ''}` },
    el('span', { class: 'tile-value' }, String(value)),
    el('span', { class: 'tile-label' }, kind ? icon(OUTCOME_ICON[kind]) : null, el('span', {}, label)));

  let seq = 0;
  const load = async () => {
    const mine = ++seq;
    message.className = 'muted';
    message.textContent = '';
    try {
      const { rows } = await get(
        `/manage/history?from=${from.value}&to=${to.value}&playerId=${encodeURIComponent(player.id)}`);
      if (mine !== seq) return; // a newer range has been asked for; its answer wins
      const counts = Object.fromEntries(OUTCOMES.map(([o]) => [o, 0]));
      for (const row of rows) counts[row.outcome] = (counts[row.outcome] ?? 0) + 1;

      summary.replaceChildren(
        tile('Booked in total', rows.length),
        ...OUTCOMES.map(([o, label]) => tile(label, counts[o], o)));
      body.replaceChildren(historyTable(rows, historyColumns));
    } catch (e) {
      if (mine !== seq) return;
      message.className = 'error';
      message.textContent = failed(e);
    }
  };

  from.addEventListener('change', load);
  to.addEventListener('change', load);
  load();

  return [
    el('div', { class: 'filters' }, field('From', from), field('To', to)),
    summary,
    body,
  ];
}

/**
 * One member's account inside their popup: the statement, plus the forms that
 * add an item, record a payment, or change either. A form replaces the tab's
 * body in the same popup; Cancel and Save both come back to the statement.
 */
function accountView(player, { dialog, tabs, reopen, onChanged }) {
  const base = `/manage/accounts/${encodeURIComponent(player.id)}`;
  const lineUrl = (line) => `${base}/lines/${encodeURIComponent(line.id)}`;

  const view = statementView({
    url: (query) => `${base}${query}`,
    actions: (line) => [
      el('button', { type: 'button', class: 'row-action', onclick: () => lineForm(line.type, line) },
        icon('edit'), el('span', {}, 'Edit')),
      el('button', { type: 'button', class: 'row-action', onclick: () => removeLine(line) },
        icon('trash'), el('span', {}, 'Delete')),
    ],
  });
  view.load();

  async function removeLine(line) {
    const what = line.type === 'ITEM' ? `“${line.label}”` : `the ${pounds(line.amountPence)} payment`;
    const sure = await confirmModal('Delete this line?',
      `${what} is removed from ${player.name}'s account for good, and their balance changes with it.`, 'Delete');
    if (!sure) return;
    try {
      await del(lineUrl(line));
      toast('Line deleted.', 'success');
      onChanged();
      view.load();
    } catch (e) {
      toast(failed(e), 'error');
    }
  }

  function lineForm(kind, existing = null) {
    const isPayment = kind === 'PAYMENT';
    const message = el('p', { class: 'muted' }, '');
    const date = el('input', { type: 'date', value: existing?.date ?? isoDay(new Date()) });
    const amount = el('input', {
      type: 'text', inputmode: 'decimal', placeholder: '12.50',
      value: existing ? (Math.abs(existing.amountPence) / 100).toFixed(2) : '',
    });
    const sign = el('select', {},
      el('option', { value: '1' }, 'Charge'),
      el('option', { value: '-1', ...(existing && existing.amountPence < 0 ? { selected: '' } : {}) }, 'Credit'));
    const label = el('input', { type: 'text', maxlength: '80', value: existing?.label ?? '' });
    const method = el('select', {}, ...Object.entries(METHOD_TEXT).map(([value, text]) =>
      el('option', { value, ...(existing?.method === value ? { selected: '' } : {}) }, text)));
    const note = el('input', { type: 'text', maxlength: '500', value: existing?.note ?? '' });

    const save = async () => {
      const pence = parsePounds(amount.value);
      if (pence === null) {
        message.className = 'error';
        message.textContent = 'Enter the amount in pounds, like 12 or 12.50.';
        return;
      }
      const fields = isPayment
        ? { date: date.value, amountPence: pence, method: method.value, note: note.value }
        : { date: date.value, amountPence: pence * Number(sign.value), label: label.value, note: note.value };
      try {
        if (existing) await patch(lineUrl(existing), fields);
        else if (isPayment) await post('/manage/accounts/lines', { kind: 'PAYMENT', playerId: player.id, ...fields });
        else await post('/manage/accounts/lines', { kind: 'ITEM', playerIds: [player.id], ...fields });
        toast(existing ? 'Saved.' : isPayment ? 'Payment recorded.' : 'Item added.', 'success');
        onChanged();
        reopen();
      } catch (e) {
        message.className = 'error';
        message.textContent = failed(e);
      }
    };

    const title = existing
      ? (isPayment ? 'Edit payment' : 'Edit item')
      : (isPayment ? 'Record a payment' : 'Add an item');
    const fields = isPayment
      ? [field('Date received', date), field('Amount (£)', amount), field('How it was paid', method)]
      : [field('Label', label), field('Amount (£)', amount), field('Charge or credit', sign), field('Date', date)];

    dialog.setBody(tabs('account'),
      el('h3', {}, title),
      el('div', { class: 'form-grid' }, ...fields, field('Note', note)),
      el('div', { class: 'modal-actions' },
        el('button', { type: 'button', onclick: reopen }, 'Cancel'),
        el('button', { type: 'button', onclick: save }, icon('checkCircle'),
          el('span', {}, existing ? 'Save changes' : isPayment ? 'Record payment' : 'Add item'))),
      message);
  }

  return [
    el('div', { class: 'modal-actions' },
      el('button', { type: 'button', onclick: () => lineForm('ITEM') },
        icon('plusCircle'), el('span', {}, 'Add item')),
      el('button', { type: 'button', onclick: () => lineForm('PAYMENT') },
        icon('checkCircle'), el('span', {}, 'Record payment'))),
    el('div', { class: 'modal-scroll' }, ...view.nodes),
  ];
}

/**
 * The details popup: everything about one member, and everything an admin can
 * do to them — including adding a new one, which is the same form with nothing
 * in it yet.
 */
function playerModal(existing, { categories, self, onChanged }) {
  const isNew = existing === null;
  const player = existing ?? { name: '', email: '', phone: '', rank: '', categoryId: '', isAdmin: false };
  const dialog = modal(isNew ? 'Add a member' : player.name);
  const message = el('p', { class: 'muted' }, '');

  const name = el('input', { type: 'text', value: player.name });
  // The address is a claimed row in the email index, so it is set once, when
  // the member is added, and shown read-only afterwards.
  const email = el('input', { type: 'email', value: player.email, ...(isNew ? {} : { disabled: '' }) });
  const phone = el('input', { type: 'tel', value: player.phone ?? '' });
  const rank = el('input', { type: 'number', min: '1', value: player.rank ?? '' });
  const category = el('select', {},
    el('option', { value: '' }, 'Choose a category'),
    ...categories.map((c) => el('option', {
      value: c.id, ...(c.id === player.categoryId ? { selected: '' } : {}),
    }, c.name)));
  const isAdmin = el('input', { type: 'checkbox', ...(player.isAdmin ? { checked: '' } : {}) });

  const run = async (fn, done) => {
    message.className = 'muted';
    message.textContent = '';
    try {
      await fn();
      toast(done, 'success');
      onChanged();
      dialog.close();
    } catch (e) {
      const detail = failed(e);
      message.className = 'error';
      message.textContent = detail;
      toast(detail, 'error');
    }
  };

  const edits = () => ({
    name: name.value,
    phone: phone.value,
    ...(rank.value ? { rank: Number(rank.value) } : {}),
    ...(category.value ? { categoryId: category.value } : {}),
    isAdmin: isAdmin.checked,
  });

  const button = (label, iconName, onclick, cls) =>
    el('button', { type: 'button', ...(cls ? { class: cls } : {}), onclick }, icon(iconName), el('span', {}, label));

  function actions() {
    if (isNew) {
      return [button('Add member', 'userPlus', () => run(
        () => post('/manage/players', {
          name: name.value, email: email.value, phone: phone.value,
          rank: Number(rank.value), categoryId: category.value, isAdmin: isAdmin.checked,
        }),
        `${name.value.trim() || 'Member'} added.`))];
    }

    const out = [];
    if (player.status === 'PENDING') {
      out.push(button('Approve', 'checkCircle', () => run(
        () => post(`/manage/players/${player.id}`, {
          action: 'approve', rank: Number(rank.value), categoryId: category.value,
        }), `${player.name} approved.`)));
      out.push(button('Reject', 'ban', () => run(
        () => post(`/manage/players/${player.id}`, { action: 'reject' }), `${player.name} rejected.`)));
    } else if (player.status === 'APPROVED') {
      out.push(button('Save changes', 'checkCircle', () => run(
        () => post(`/manage/players/${player.id}`, { action: 'edit', ...edits() }),
        `${player.name} updated.`)));
      out.push(button('Deactivate', 'userMinus', () => run(
        () => post(`/manage/players/${player.id}`, { action: 'deactivate' }),
        `${player.name} deactivated.`)));
    } else {
      // Rejected or deactivated: approve is what puts somebody back, and it
      // needs the rank and category this form is already holding.
      out.push(button('Reactivate', 'undo', () => run(
        () => post(`/manage/players/${player.id}`, {
          action: 'approve', rank: Number(rank.value), categoryId: category.value,
        }), `${player.name} reactivated.`)));
    }

    if (player.id !== self?.id) {
      out.push(button('Delete', 'trash', async () => {
        const sure = await confirmModal('Delete this member?',
          `${player.name} and their claim on ${player.email} are removed for good. `
          + 'Anyone who has already booked, or has anything on their account, cannot be deleted '
          + '— deactivate them instead.',
          'Delete');
        if (sure) await run(() => del(`/manage/players/${player.id}`), `${player.name} deleted.`);
      }, 'danger'));
    }
    return out;
  }

  const details = () => [
    el('div', { class: 'form-grid' },
      field('Name', name),
      field('Email', email),
      field('Phone', phone),
      field('Rank', rank),
      field('Category', category),
      el('label', { class: 'form-field form-check' }, isAdmin, el('span', {}, 'Club admin')),
    ),
    isNew ? null : el('p', { class: 'muted' },
      `${STATUS_TEXT[player.status] ?? player.status} · joined ${day(player.createdAt)}`),
    el('div', { class: 'modal-actions' }, ...actions()),
    message,
  ];

  const tab = (label, iconName, on, draw) => {
    const b = el('button', { type: 'button', class: on ? 'tab tab-on' : 'tab', onclick: draw },
      icon(iconName), el('span', {}, label));
    return b;
  };

  const showDetails = () => dialog.setBody(
    isNew ? null : tabs('details'), ...details());
  const showHistory = () => dialog.setBody(
    tabs('history'), ...historyView(player, message), message);
  // The Account tab stays open after a change, so the list behind is refreshed
  // without closing the popup.
  const showAccount = () => dialog.setBody(
    tabs('account'), ...accountView(player, { dialog, tabs, reopen: showAccount, onChanged }));

  // Only a member who already exists has tabs at all (showDetails, above).
  function tabs(active) {
    return el('div', { class: 'tabs' },
      tab('Details', 'users', active === 'details', showDetails),
      tab('Playing history', 'history', active === 'history', showHistory),
      tab('Account', 'clock', active === 'account', showAccount));
  }

  showDetails();
  return dialog;
}

export async function playersPage() {
  const [playerRes, categoryRes, accountRes] = await Promise.all([
    get('/manage/players'), get('/manage/categories'), get('/manage/accounts').catch(() => null),
  ]);
  let players = playerRes.players;
  // One pass over the slots answers every row's Hours and Due (spec §6.1) — but
  // a failure there must not sink the rest of the page, so it is caught above
  // and Hours/Due just show as unavailable.
  let accountsFailed = accountRes === null;
  let accounts = accountsFailed ? new Map() : new Map(accountRes.accounts.map((a) => [a.playerId, a]));
  let billingStart = accountsFailed ? null : accountRes.billingStart;
  const categories = categoryRes.categories;
  // Who is signed in, so the popup can withhold Delete on their own account —
  // the API refuses it anyway, and offering it would only teach otherwise.
  const me = whoami();

  const catName = (id) => categories.find((c) => c.id === id)?.name ?? '—';

  const search = el('input', { type: 'search', placeholder: 'Search name or email' });
  const category = el('select', {}, el('option', { value: '' }, 'All categories'),
    ...categories.map((c) => el('option', { value: c.id }, c.name)));
  const status = el('select', {}, el('option', { value: '' }, 'All statuses'),
    ...Object.entries(STATUS_TEXT).map(([k, v]) => el('option', { value: k }, v)));

  const tbody = el('tbody');
  const counter = el('span', { class: 'pagelabel' });
  const empty = el('p', { class: 'muted' }, '');
  let page = 1;

  const step = (label, iconName, delta) => {
    const b = el('button', { type: 'button', title: label, 'aria-label': label }, icon(iconName));
    b.addEventListener('click', () => { page += delta; draw(); });
    return b;
  };
  const prev = step('Previous page', 'chevronLeft', -1);
  const next = step('Next page', 'chevronRight', +1);
  const pager = el('div', { class: 'pager' }, prev, counter, next);

  // Searching and filtering happen here rather than in the API because the
  // whole roster is one small list that is already loaded: a club has tens of
  // members, and a round trip per keystroke would make the search feel worse
  // for no gain in accuracy.
  const matching = () => {
    const term = search.value.trim().toLowerCase();
    return players.filter((p) =>
      (term === '' || p.name.toLowerCase().includes(term) || p.email.toLowerCase().includes(term))
      && (category.value === '' || p.categoryId === category.value)
      && (status.value === '' || p.status === status.value));
  };

  const refresh = async () => {
    const [p, a] = await Promise.all([get('/manage/players'), get('/manage/accounts').catch(() => null)]);
    players = p.players;
    accountsFailed = a === null;
    accounts = accountsFailed ? new Map() : new Map(a.accounts.map((row) => [row.playerId, row]));
    billingStart = accountsFailed ? null : a.billingStart;
    draw();
  };

  const openPlayer = (p) => playerModal(p, { categories, self: me, onChanged: refresh });

  const row = (p) => el('tr', {},
    el('td', {}, p.name),
    el('td', { class: 'cell-dim' }, p.email),
    el('td', {}, catName(p.categoryId)),
    el('td', {}, p.rank == null ? '—' : String(p.rank)),
    el('td', {}, el('span', { class: `tag tag-${p.status.toLowerCase()}` },
      STATUS_TEXT[p.status] ?? p.status)),
    // Hours wait for a rate; Due never does, since items and payments make it
    // up before any rate is set. Neither can show anything when the accounts
    // call itself failed — including a balanceClass, which would claim a
    // balance that was never loaded.
    el('td', {}, accountsFailed || billingStart === null ? '—' : hoursText(accounts.get(p.id)?.hours ?? 0)),
    accountsFailed
      ? el('td', {}, '—')
      : el('td', { class: balanceClass(accounts.get(p.id)?.balancePence ?? 0) },
        pounds(accounts.get(p.id)?.balancePence ?? 0)),
    el('td', {}, el('button', {
      type: 'button', class: 'row-action', onclick: () => openPlayer(p),
    }, icon('edit'), el('span', {}, 'Edit'))));

  function draw() {
    const visible = matching();
    const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
    page = Math.min(Math.max(1, page), pageCount);
    const start = (page - 1) * PAGE_SIZE;

    tbody.replaceChildren(...visible.slice(start, start + PAGE_SIZE).map(row));
    counter.textContent = `Page ${page} of ${pageCount} · ${visible.length} member`
      + `${visible.length === 1 ? '' : 's'}`;
    prev.disabled = page <= 1;
    next.disabled = page >= pageCount;
    prev.hidden = next.hidden = pageCount <= 1;
    pager.hidden = visible.length === 0;
    empty.textContent = visible.length === 0
      ? (players.length === 0 ? 'No members yet.' : 'No members match this search.')
      : '';
  }

  // A new search is a new list, so it starts at its first page.
  const restart = () => { page = 1; draw(); };
  search.addEventListener('input', restart);
  category.addEventListener('change', restart);
  status.addEventListener('change', restart);
  draw();

  return el('section', { class: 'card' },
    el('div', { class: 'card-head' },
      el('h2', { class: 'h-icon' }, icon('users'), el('span', {}, 'Members')),
      el('button', {
        type: 'button',
        onclick: () => playerModal(null, { categories, self: me, onChanged: refresh }),
      }, icon('userPlus'), el('span', {}, 'Add member'))),
    el('div', { class: 'filters' },
      el('label', { class: 'field' }, icon('search'), search),
      el('label', { class: 'field' }, icon('filter'), category),
      el('label', { class: 'field' }, icon('filter'), status)),
    el('div', { class: 'table-scroll' }, el('table', {}, el('thead', {}, el('tr', {},
      el('th', {}, 'Name'), el('th', {}, 'Email'), el('th', {}, 'Category'),
      el('th', {}, 'Rank'), el('th', {}, 'Status'),
      el('th', {}, 'Hours'), el('th', {}, 'Due'), el('th', {}, ''))), tbody)),
    empty,
    accountsFailed
      ? el('p', { class: 'muted' }, 'Hours and Due could not be loaded just now — the rest of this page still works.')
      : billingStart === null
        ? el('p', { class: 'muted' }, 'Hours are counted once an hourly rate is set — Admin → Rates & fees.')
        : null,
    pager);
}
