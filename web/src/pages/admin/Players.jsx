import { useEffect, useState } from 'react';
import { del, failed, get, patch, post } from '../../lib/api.js';
import { dateText, day, daysAgo, isoDay } from '../../lib/dates.js';
import { usePageData } from '../../lib/hooks.js';
import { balanceClass, hoursText, METHOD_TEXT, parsePounds, pounds } from '../../lib/money.js';
import { useSession } from '../../session.jsx';
import { Labelled, OUTCOME_ICON } from '../../components/Icon.jsx';
import { HistoryTable } from '../../components/HistoryTable.jsx';
import { Modal, confirmModal } from '../../components/Modal.jsx';
import { Statement } from '../../components/Statement.jsx';
import { FilterField, FormField, Gate, Message, Pager, Tile } from '../../components/common.jsx';
import { toast } from '../../components/Toasts.jsx';

const PAGE_SIZE = 25;

const STATUS_TEXT = {
  PENDING: 'Pending',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  DEACTIVATED: 'Deactivated',
};

/** The five outcomes in the order the summary reads them, with a tile's short label. */
const OUTCOMES = [
  ['PLAYED', 'Played'],
  ['NOT_PROMOTED', 'Not promoted'],
  ['WITHDREW', 'Withdrew'],
  ['REMOVED', 'Removed'],
  ['SLOT_CANCELLED', 'Cancelled'],
];

/**
 * One member's record over a date range, totals first. The counts come from
 * the rows themselves, so they can never disagree with the table under them.
 */
function HistoryTab({ player }) {
  const [from, setFrom] = useState(daysAgo(365));
  const [to, setTo] = useState(isoDay(new Date()));
  const [rows, setRows] = useState(null);
  const [message, setMessage] = useState(null);

  useEffect(() => {
    let live = true;
    setMessage(null);
    get(`/manage/history?from=${from}&to=${to}&playerId=${encodeURIComponent(player.id)}`).then(
      (answer) => { if (live) setRows(answer.rows); },
      (e) => { if (live) setMessage({ cls: 'error', text: failed(e) }); },
    );
    return () => { live = false; };
  }, [from, to, player.id]);

  const counts = Object.fromEntries(OUTCOMES.map(([o]) => [o, 0]));
  for (const row of rows ?? []) counts[row.outcome] = (counts[row.outcome] ?? 0) + 1;

  return (
    <>
      <div className="filters">
        <FormField label="From"><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></FormField>
        <FormField label="To"><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></FormField>
      </div>
      <div className="summary">
        {rows && (
          <>
            <Tile label="Booked in total" value={String(rows.length)} />
            {OUTCOMES.map(([o, label]) => (
              <Tile key={o} label={label} value={String(counts[o])} className={`tile-${o}`} icon={OUTCOME_ICON[o]} />
            ))}
          </>
        )}
      </div>
      <div className="modal-scroll">{rows ? <HistoryTable rows={rows} /> : !message && <p className="muted">Loading…</p>}</div>
      <Message value={message} />
    </>
  );
}

/** Add or change one item or payment; Cancel and Save both return to the statement. */
function LineForm({ player, kind, existing, onDone, onChanged }) {
  const isPayment = kind === 'PAYMENT';
  const [date, setDate] = useState(existing?.date ?? isoDay(new Date()));
  const [amount, setAmount] = useState(existing ? (Math.abs(existing.amountPence) / 100).toFixed(2) : '');
  const [sign, setSign] = useState(existing && existing.amountPence < 0 ? '-1' : '1');
  const [label, setLabel] = useState(existing?.label ?? '');
  const [method, setMethod] = useState(existing?.method ?? 'CASH');
  const [note, setNote] = useState(existing?.note ?? '');
  const [message, setMessage] = useState(null);

  const save = async () => {
    const pence = parsePounds(amount);
    if (pence === null) {
      setMessage({ cls: 'error', text: 'Enter the amount in pounds, like 12 or 12.50.' });
      return;
    }
    const fields = isPayment
      ? { date, amountPence: pence, method, note }
      : { date, amountPence: pence * Number(sign), label, note };
    try {
      if (existing) {
        await patch(`/manage/accounts/${encodeURIComponent(player.id)}/lines/${encodeURIComponent(existing.id)}`, fields);
      } else if (isPayment) {
        await post('/manage/accounts/lines', { kind: 'PAYMENT', playerId: player.id, ...fields });
      } else {
        await post('/manage/accounts/lines', { kind: 'ITEM', playerIds: [player.id], ...fields });
      }
      toast(existing ? 'Saved.' : isPayment ? 'Payment recorded.' : 'Item added.', 'success');
      onChanged();
      onDone();
    } catch (e) {
      setMessage({ cls: 'error', text: failed(e) });
    }
  };

  const title = existing ? (isPayment ? 'Edit payment' : 'Edit item') : (isPayment ? 'Record a payment' : 'Add an item');
  return (
    <>
      <h3>{title}</h3>
      <div className="form-grid">
        {isPayment ? (
          <>
            <FormField label="Date received"><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></FormField>
            <FormField label="Amount (£)"><input type="text" inputMode="decimal" placeholder="12.50" value={amount} onChange={(e) => setAmount(e.target.value)} /></FormField>
            <FormField label="How it was paid">
              <select value={method} onChange={(e) => setMethod(e.target.value)}>
                {Object.entries(METHOD_TEXT).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
              </select>
            </FormField>
          </>
        ) : (
          <>
            <FormField label="Label"><input type="text" maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} /></FormField>
            <FormField label="Amount (£)"><input type="text" inputMode="decimal" placeholder="12.50" value={amount} onChange={(e) => setAmount(e.target.value)} /></FormField>
            <FormField label="Charge or credit">
              <select value={sign} onChange={(e) => setSign(e.target.value)}>
                <option value="1">Charge</option>
                <option value="-1">Credit</option>
              </select>
            </FormField>
            <FormField label="Date"><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></FormField>
          </>
        )}
        <FormField label="Note"><input type="text" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></FormField>
      </div>
      <div className="modal-actions">
        <button type="button" onClick={onDone}>Cancel</button>
        <button type="button" onClick={save}>
          <Labelled icon="checkCircle">{existing ? 'Save changes' : isPayment ? 'Record payment' : 'Add item'}</Labelled>
        </button>
      </div>
      <Message value={message} />
    </>
  );
}

/** One member's account: the statement, and the forms that add to or change it. */
function AccountTab({ player, onChanged }) {
  // null: the statement; otherwise { kind, existing } for the form showing instead.
  const [form, setForm] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const removeLine = async (line) => {
    const what = line.type === 'ITEM' ? `“${line.label}”` : `the ${pounds(line.amountPence)} payment`;
    const sure = await confirmModal('Delete this line?',
      `${what} is removed from ${player.name}'s account for good, and their balance changes with it.`, 'Delete');
    if (!sure) return;
    try {
      await del(`/manage/accounts/${encodeURIComponent(player.id)}/lines/${encodeURIComponent(line.id)}`);
      toast('Line deleted.', 'success');
      onChanged();
      setRefreshKey((n) => n + 1);
    } catch (e) {
      toast(failed(e), 'error');
    }
  };

  if (form) {
    return (
      <LineForm player={player} kind={form.kind} existing={form.existing}
        onDone={() => setForm(null)} onChanged={onChanged} />
    );
  }

  return (
    <>
      <div className="modal-actions">
        <button type="button" onClick={() => setForm({ kind: 'ITEM', existing: null })}><Labelled icon="plusCircle">Add item</Labelled></button>
        <button type="button" onClick={() => setForm({ kind: 'PAYMENT', existing: null })}><Labelled icon="checkCircle">Record payment</Labelled></button>
      </div>
      <div className="modal-scroll">
        <Statement
          url={(query) => `/manage/accounts/${encodeURIComponent(player.id)}${query}`}
          refreshKey={refreshKey}
          actions={(line) => (
            <>
              <button type="button" className="row-action" onClick={() => setForm({ kind: line.type, existing: line })}>
                <Labelled icon="edit">Edit</Labelled>
              </button>
              <button type="button" className="row-action" onClick={() => removeLine(line)}>
                <Labelled icon="trash">Delete</Labelled>
              </button>
            </>
          )}
        />
      </div>
    </>
  );
}

/** The member's own fields, and the actions their status allows. */
function DetailsTab({ existing, categories, self, onClose, onChanged }) {
  const isNew = existing === null;
  const player = existing ?? { name: '', email: '', phone: '', rank: '', categoryId: '', isAdmin: false };
  const [name, setName] = useState(player.name);
  const [email, setEmail] = useState(player.email);
  const [phone, setPhone] = useState(player.phone ?? '');
  const [rank, setRank] = useState(player.rank == null ? '' : String(player.rank));
  const [categoryId, setCategoryId] = useState(player.categoryId ?? '');
  const [isAdmin, setIsAdmin] = useState(player.isAdmin);
  const [message, setMessage] = useState(null);

  const run = async (fn, done) => {
    setMessage(null);
    try {
      await fn();
      toast(done, 'success');
      onChanged();
      onClose();
    } catch (e) {
      const detail = failed(e);
      setMessage({ cls: 'error', text: detail });
      toast(detail, 'error');
    }
  };

  const update = (body, done) => run(() => post(`/manage/players/${player.id}`, body), done);
  const approve = (done) => update({ action: 'approve', rank: Number(rank), categoryId }, done);

  const actions = [];
  if (isNew) {
    actions.push(['Add member', 'userPlus', () => run(
      () => post('/manage/players', { name, email, phone, rank: Number(rank), categoryId, isAdmin }),
      `${name.trim() || 'Member'} added.`)]);
  } else if (player.status === 'PENDING') {
    actions.push(['Approve', 'checkCircle', () => approve(`${player.name} approved.`)]);
    actions.push(['Reject', 'ban', () => update({ action: 'reject' }, `${player.name} rejected.`)]);
  } else if (player.status === 'APPROVED') {
    actions.push(['Save changes', 'checkCircle', () => update({
      action: 'edit', name, phone, isAdmin,
      ...(rank ? { rank: Number(rank) } : {}),
      ...(categoryId ? { categoryId } : {}),
    }, `${player.name} updated.`)]);
    actions.push(['Deactivate', 'userMinus', () => update({ action: 'deactivate' }, `${player.name} deactivated.`)]);
  } else {
    // Rejected or deactivated: approving is what puts somebody back.
    actions.push(['Reactivate', 'undo', () => approve(`${player.name} reactivated.`)]);
  }
  // The API refuses deleting yourself anyway; offering it would only teach otherwise.
  if (!isNew && player.id !== self?.id) {
    actions.push(['Delete', 'trash', async () => {
      const sure = await confirmModal('Delete this member?',
        `${player.name} and their claim on ${player.email} are removed for good. `
        + 'Anyone who has already booked, or has anything on their account, cannot be deleted '
        + '— deactivate them instead.', 'Delete');
      if (sure) await run(() => del(`/manage/players/${player.id}`), `${player.name} deleted.`);
    }, 'danger']);
  }

  return (
    <>
      <div className="form-grid">
        <FormField label="Name"><input type="text" value={name} onChange={(e) => setName(e.target.value)} /></FormField>
        {/* Set once, when the member is added: it is their sign-in identity. */}
        <FormField label="Email"><input type="email" value={email} disabled={!isNew} onChange={(e) => setEmail(e.target.value)} /></FormField>
        <FormField label="Phone"><input type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} /></FormField>
        <FormField label="Rank"><input type="number" min="1" value={rank} onChange={(e) => setRank(e.target.value)} /></FormField>
        <FormField label="Category">
          <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">Choose a category</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </FormField>
        <label className="form-field form-check">
          <input type="checkbox" checked={isAdmin} onChange={(e) => setIsAdmin(e.target.checked)} /><span>Club admin</span>
        </label>
      </div>
      {!isNew && <p className="muted">{`${STATUS_TEXT[player.status] ?? player.status} · joined ${day(player.createdAt)}`}</p>}
      <div className="modal-actions">
        {actions.map(([label, icon, onClick, cls]) => (
          <button key={label} type="button" className={cls} onClick={onClick}><Labelled icon={icon}>{label}</Labelled></button>
        ))}
      </div>
      <Message value={message} />
    </>
  );
}

const YES_NO = { yes: 'Yes', no: 'No' };

/** The membership form the member filled in, read-only. It holds health details: admins only. */
function MembershipTab({ player }) {
  const [data, setData] = useState(undefined);
  const [message, setMessage] = useState(null);

  useEffect(() => {
    let live = true;
    get(`/manage/players/${encodeURIComponent(player.id)}/membership`).then(
      (answer) => { if (live) setData(answer); },
      (e) => {
        if (!live) return;
        if (e?.status === 404) setData(null);
        else setMessage({ cls: 'error', text: failed(e) });
      },
    );
    return () => { live = false; };
  }, [player.id]);

  if (message) return <Message value={message} />;
  if (data === undefined) return <p className="muted">Loading…</p>;
  if (data === null) {
    return <p className="muted">No membership form on file. Members added by an admin, or registered before the form existed, have none.</p>;
  }

  const { applicant: a, emergency: e, health: h, signature } = data.form;
  const contact = (c) => [
    ['Name', `${c.firstName} ${c.lastName}`], ['Mobile', c.mobile],
    ['Home phone', c.homePhone || '—'], ['Email', c.email || '—'],
  ];
  const answer = (yn, details) => (yn === 'yes' ? `Yes — ${details}` : YES_NO[yn] ?? '—');
  const groups = [
    ['Personal details', [
      ...contact(a), ['Date of birth', dateText(a.dateOfBirth)], ['Address', a.address], ['Postcode', a.postcode],
    ]],
    ['Emergency contact', contact(e)],
    ['Health', [
      ['Activities they cannot do', answer(h.activityRestrictions, h.activityRestrictionsDetails)],
      ['Disabilities or medical conditions', answer(h.medicalConditions, h.medicalConditionsDetails)],
      ['Medication', h.medication || '—'],
      ['Allergies', answer(h.allergies, h.allergiesDetails)],
    ]],
    ['Consent', [
      ['Rules, privacy policy, information true', 'All accepted'],
      ['Signed', `${signature}, ${day(data.submittedAt)}`],
      ['Email confirmed', data.verifiedAt ? day(data.verifiedAt) : '—'],
    ]],
  ];

  return (
    <div className="membership-record">
      {groups.map(([title, rows]) => (
        <div key={title}>
          <h3>{title}</h3>
          <dl>
            {rows.map(([label, value]) => (
              <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
            ))}
          </dl>
        </div>
      ))}
    </div>
  );
}

function Tab({ id, icon, label, current, onSelect }) {
  return (
    <button type="button" className={current === id ? 'tab tab-on' : 'tab'} onClick={() => onSelect(id)}>
      <Labelled icon={icon}>{label}</Labelled>
    </button>
  );
}

/** Everything about one member — or a new one, which is the same form, empty. */
function PlayerModal({ existing, categories, self, onClose, onChanged }) {
  const [tab, setTab] = useState('details');

  return (
    <Modal title={existing ? existing.name : 'Add a member'} onClose={onClose}>
      {/* Only a member who already exists has a history or an account. */}
      {existing && (
        <div className="tabs">
          <Tab id="details" icon="users" label="Details" current={tab} onSelect={setTab} />
          <Tab id="history" icon="history" label="Playing history" current={tab} onSelect={setTab} />
          <Tab id="account" icon="clock" label="Account" current={tab} onSelect={setTab} />
          <Tab id="membership" icon="bookmark" label="Membership form" current={tab} onSelect={setTab} />
        </div>
      )}
      {tab === 'details' && (
        <DetailsTab existing={existing} categories={categories} self={self} onClose={onClose} onChanged={onChanged} />
      )}
      {tab === 'history' && <HistoryTab player={existing} />}
      {tab === 'account' && <AccountTab player={existing} onChanged={onChanged} />}
      {tab === 'membership' && <MembershipTab player={existing} />}
    </Modal>
  );
}

async function loadMembers() {
  const [players, categories, accounts] = await Promise.all([
    get('/manage/players'),
    get('/manage/categories'),
    // Hours and Due are worth having, but not at the cost of the whole page.
    get('/manage/accounts').catch(() => null),
  ]);
  return { players: players.players, categories: categories.categories, accounts };
}

function Members({ players, categories, accounts: accountRes, reload }) {
  const { me } = useSession();
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  // undefined: closed; null: adding; a player: editing them.
  const [open, setOpen] = useState(undefined);

  const accountsFailed = accountRes === null;
  const accounts = new Map((accountRes?.accounts ?? []).map((a) => [a.playerId, a]));
  const billingStart = accountRes?.billingStart ?? null;
  const catName = (id) => categories.find((c) => c.id === id)?.name ?? '—';

  // Filtered here, not by the API: a club is tens of members, already loaded,
  // and a round trip per keystroke would only make the search feel worse.
  const term = search.trim().toLowerCase();
  const visible = players.filter((p) =>
    (term === '' || p.name.toLowerCase().includes(term) || p.email.toLowerCase().includes(term))
    && (category === '' || p.categoryId === category)
    && (status === '' || p.status === status));
  const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const current = Math.min(Math.max(1, page), pageCount);
  const shown = visible.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);

  // A new search is a new list, so it starts at its first page.
  const filter = (set) => (event) => { set(event.target.value); setPage(1); };

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="h-icon"><Labelled icon="users">Members</Labelled></h2>
        <button type="button" onClick={() => setOpen(null)}><Labelled icon="userPlus">Add member</Labelled></button>
      </div>
      <div className="filters">
        <FilterField icon="search"><input type="search" placeholder="Search name or email" value={search} onChange={filter(setSearch)} /></FilterField>
        <FilterField icon="filter">
          <select value={category} onChange={filter(setCategory)}>
            <option value="">All categories</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </FilterField>
        <FilterField icon="filter">
          <select value={status} onChange={filter(setStatus)}>
            <option value="">All statuses</option>
            {Object.entries(STATUS_TEXT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </FilterField>
      </div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr><th>Name</th><th>Email</th><th>Category</th><th>Rank</th><th>Status</th><th>Hours</th><th>Due</th><th /></tr>
          </thead>
          <tbody>
            {shown.map((p) => {
              const account = accounts.get(p.id);
              return (
                <tr key={p.id}>
                  <td>{p.name}</td>
                  <td className="cell-dim">{p.email}</td>
                  <td>{catName(p.categoryId)}</td>
                  <td>{p.rank == null ? '—' : String(p.rank)}</td>
                  <td><span className={`tag tag-${p.status.toLowerCase()}`}>{STATUS_TEXT[p.status] ?? p.status}</span></td>
                  {/* Hours wait for a rate; Due never does. Neither shows anything if the accounts failed to load. */}
                  <td>{accountsFailed || billingStart === null ? '—' : hoursText(account?.hours ?? 0)}</td>
                  {accountsFailed
                    ? <td>—</td>
                    : <td className={balanceClass(account?.balancePence ?? 0)}>{pounds(account?.balancePence ?? 0)}</td>}
                  <td>
                    <button type="button" className="row-action" onClick={() => setOpen(p)}><Labelled icon="edit">Edit</Labelled></button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="muted">
        {visible.length === 0 ? (players.length === 0 ? 'No members yet.' : 'No members match this search.') : ''}
      </p>
      {accountsFailed && <p className="muted">Hours and Due could not be loaded just now — the rest of this page still works.</p>}
      {!accountsFailed && billingStart === null && (
        <p className="muted">Hours are counted once an hourly rate is set — Admin → Rates &amp; fees.</p>
      )}
      <Pager page={current} pageCount={pageCount} total={visible.length} noun="member" onPage={setPage} />
      {open !== undefined && (
        <PlayerModal existing={open} categories={categories} self={me} onClose={() => setOpen(undefined)} onChanged={reload} />
      )}
    </section>
  );
}

export function PlayersPage() {
  const state = usePageData(loadMembers);
  return <Gate state={state}>{(data, reload) => <Members {...data} reload={reload} />}</Gate>;
}
