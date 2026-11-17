import { useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { del, failed, get, patch, post } from '../../lib/api.js';
import { when } from '../../lib/dates.js';
import { usePageData } from '../../lib/hooks.js';
import { Labelled } from '../../components/Icon.jsx';
import { MemberPicker } from '../../components/MemberPicker.jsx';
import { Modal, confirmModal } from '../../components/Modal.jsx';
import { FilterField, FormField, Gate, Message } from '../../components/common.jsx';
import { toast } from '../../components/Toasts.jsx';

/** A datetime-local value as an ISO instant, or null when it is empty or invalid. */
const isoOf = (value) => {
  const date = new Date(value);
  return value && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
};

/** An ISO instant as the value a datetime-local input takes, in this browser's time. */
function toLocalInput(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Everything about a slot, in one popup: where, when, how many courts and
 * players per court, and whether it is free — plus cancelling it. Only what
 * actually changed is sent, so editing the courts does not tell everyone
 * their session has moved.
 */
function SlotEditModal({ slotId, venues, onClose, onSaved }) {
  const state = usePageData(() => get(`/manage/slots/${slotId}/roster`), [slotId]);
  return (
    <Modal title="Edit slot" onClose={onClose}>
      <Gate state={state}>
        {(slot) => <SlotEditForm slot={slot} venues={venues} onClose={onClose} onSaved={onSaved} />}
      </Gate>
    </Modal>
  );
}

function SlotEditForm({ slot, venues, onClose, onSaved }) {
  const finished = slot.status === 'COMPLETED' || slot.status === 'CANCELLED';
  const [form, setForm] = useState({
    venueId: slot.venueId,
    startsAt: toLocalInput(slot.startsAt),
    endsAt: toLocalInput(slot.endsAt),
    courts: String(slot.courtCount),
    maxPerCourt: String(slot.maxPerCourt),
    minPerCourt: String(slot.minPerCourt),
    free: slot.free === true,
  });
  const [message, setMessage] = useState(null);
  const set = (key) => (event) => {
    const { type, checked, value } = event.target;
    setForm((f) => ({ ...f, [key]: type === 'checkbox' ? checked : value }));
  };

  const save = async () => {
    const start = isoOf(form.startsAt);
    const end = isoOf(form.endsAt);
    if (start === null || end === null) {
      setMessage({ cls: 'error', text: 'Enter both a start and an end date and time.' });
      return;
    }
    const changes = {};
    if (form.venueId !== slot.venueId) changes.venueId = form.venueId;
    if (start !== slot.startsAt) changes.startsAt = start;
    if (end !== slot.endsAt) changes.endsAt = end;
    if (Number(form.courts) !== slot.courtCount) changes.courtCount = Number(form.courts);
    if (Number(form.maxPerCourt) !== slot.maxPerCourt) changes.maxPerCourt = Number(form.maxPerCourt);
    if (Number(form.minPerCourt) !== slot.minPerCourt) changes.minPerCourt = Number(form.minPerCourt);
    if (form.free !== (slot.free === true)) changes.free = form.free;
    if (Object.keys(changes).length === 0) {
      onClose();
      return;
    }
    try {
      const result = await patch(`/manage/slots/${slot.id}`, changes);
      const moved = changes.venueId || changes.startsAt || changes.endsAt;
      toast(
        `Slot updated${moved ? ' — everyone booked has been emailed the change' : ''}.`
          + (result.overCapacity > 0 ? ` ${result.overCapacity} more confirmed than it now has room for; nobody was removed.` : ''),
        'success',
      );
      onClose();
      onSaved();
    } catch (e) {
      setMessage({ cls: 'error', text: failed(e) });
    }
  };

  const cancelSlot = async () => {
    const sure = await confirmModal('Cancel this slot?',
      `The session at ${slot.venueName}, ${when(slot.startsAt)} is cancelled and everyone booked on it is emailed. This cannot be undone.`,
      'Cancel slot');
    if (!sure) return;
    try {
      await del(`/manage/slots/${slot.id}`);
      toast('Slot cancelled — everyone booked has been emailed.', 'success');
      onClose();
      onSaved();
    } catch (e) {
      setMessage({ cls: 'error', text: failed(e) });
    }
  };

  return (
    <>
      {finished && (
        <p className="muted">
          {`This session is ${slot.status.toLowerCase()}, so only whether it was free can change.`}
        </p>
      )}
      <div className="form-grid">
        <FormField label="Venue">
          <select value={form.venueId} onChange={set('venueId')} disabled={finished}>
            {/* A venue deleted since keeps its name on the slot. */}
            {!venues.some((v) => v.id === slot.venueId) && <option value={slot.venueId}>{slot.venueName}</option>}
            {venues.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </FormField>
        <FormField label="Starts"><input type="datetime-local" value={form.startsAt} onChange={set('startsAt')} disabled={finished} /></FormField>
        <FormField label="Ends"><input type="datetime-local" value={form.endsAt} onChange={set('endsAt')} disabled={finished} /></FormField>
        <FormField label="Courts"><input type="number" min="1" value={form.courts} onChange={set('courts')} disabled={finished} /></FormField>
        <FormField label="Max per court"><input type="number" min="1" value={form.maxPerCourt} onChange={set('maxPerCourt')} disabled={finished} /></FormField>
        <FormField label="Min per court"><input type="number" min="1" value={form.minPerCourt} onChange={set('minPerCourt')} disabled={finished} /></FormField>
        <label className="form-field form-check">
          <input type="checkbox" checked={form.free} onChange={set('free')} /><span>Free session</span>
        </label>
      </div>
      <p className="muted">
        {`${slot.confirmed} confirmed, ${slot.waiting} waiting. More courts or players per court fill from the waiting list; `
          + 'a new time or venue is emailed to everyone booked.'}
      </p>
      <div className="modal-actions">
        <button type="button" onClick={save}><Labelled icon="checkCircle">Save changes</Labelled></button>
        {!finished && (
          <button type="button" className="danger" onClick={cancelSlot}><Labelled icon="ban">Cancel slot</Labelled></button>
        )}
      </div>
      <Message value={message} />
    </>
  );
}

function SlotList({ slots, venues, reload }) {
  const navigate = useNavigate();
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState({
    venueId: venues[0]?.id ?? '', startsAt: '', endsAt: '', courts: '2', maxPerCourt: '', free: false,
  });
  const [message, setMessage] = useState(null);
  const set = (key) => (event) => {
    const { type, checked, value } = event.target;
    setForm((f) => ({ ...f, [key]: type === 'checkbox' ? checked : value }));
  };

  const create = async () => {
    // Said in words before anything is sent: an empty field is not worth a round trip.
    const start = isoOf(form.startsAt);
    const end = isoOf(form.endsAt);
    if (start === null || end === null) {
      setMessage({
        cls: 'error',
        text: start === null && end === null
          ? 'Enter both a start and an end date and time.'
          : `Enter a valid ${start === null ? 'start' : 'end'} date and time.`,
      });
      return;
    }
    if (!form.venueId) {
      setMessage({ cls: 'error', text: 'Add a venue first — a slot has to be somewhere.' });
      return;
    }
    try {
      await post('/manage/slots', {
        venueId: form.venueId,
        startsAt: start,
        endsAt: end,
        courtCount: Number(form.courts),
        // Blank means the server default — only sent when the admin types one.
        ...(form.maxPerCourt ? { maxPerCourt: Number(form.maxPerCourt) } : {}),
        free: form.free,
      });
      toast(`Slot created — ${when(start)}.`, 'success');
      setMessage(null);
      reload();
    } catch (e) {
      const detail = failed(e);
      setMessage({ cls: 'error', text: detail });
      toast(detail, 'error');
    }
  };

  // An admin sees every week here, not just the two a member may book:
  // slots are created before their week opens.
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="h-icon"><Labelled icon="calendar">Slots</Labelled></h2>
      </div>
      <div className="form-grid">
        <FormField label="Venue">
          <select value={form.venueId} onChange={set('venueId')}>
            {venues.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </FormField>
        <FormField label="Starts"><input type="datetime-local" value={form.startsAt} onChange={set('startsAt')} /></FormField>
        <FormField label="Ends"><input type="datetime-local" value={form.endsAt} onChange={set('endsAt')} /></FormField>
        <FormField label="Courts"><input type="number" min="1" value={form.courts} onChange={set('courts')} /></FormField>
        <FormField label="Max per court">
          <input type="number" min="1" placeholder="5" value={form.maxPerCourt} onChange={set('maxPerCourt')} />
        </FormField>
        <label className="form-field form-check">
          <input type="checkbox" checked={form.free} onChange={set('free')} /><span>Free session</span>
        </label>
      </div>
      <div className="modal-actions">
        <button type="button" onClick={create}><Labelled icon="plusCircle">Create slot</Labelled></button>
      </div>
      <Message value={message} />
      <div className="table-scroll">
        <table>
          <thead><tr><th>When</th><th>Venue</th><th>Booked</th><th>Status</th><th /></tr></thead>
          <tbody>
            {slots.map((s) => (
              <tr key={s.id}>
                <td>{when(s.startsAt)}</td>
                <td>{s.venueName}</td>
                <td>{`${s.confirmed}/${s.capacity}`}</td>
                <td>{s.status}</td>
                <td>
                  <button type="button" className="row-action" onClick={() => setEditing(s.id)}>
                    <Labelled icon="edit">Edit</Labelled>
                  </button>
                  <button type="button" className="row-action" onClick={() => navigate(`/admin/slots/${s.id}`)}>
                    <Labelled icon="users">Roster</Labelled>
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing && <SlotEditModal slotId={editing} venues={venues} onClose={() => setEditing(null)} onSaved={reload} />}
    </section>
  );
}

export function AdminSlotsPage() {
  const state = usePageData(() => Promise.all([get('/slots'), get('/manage/venues')]));
  return (
    <Gate state={state}>
      {([{ slots }, { venues }], reload) => <SlotList slots={slots} venues={venues} reload={reload} />}
    </Gate>
  );
}

/**
 * One roster row. Each control acts the moment it changes; one the server
 * refuses is put back, so a row never shows a state the slot is not in. The
 * parent keys each row on its data, so a successful action — which reloads
 * the roster — remounts the row from what the server now says.
 */
function RosterRow({ r, run, onMessage }) {
  const confirmed = r.status === 'CONFIRMED';
  const [status, setStatus] = useState(r.status);
  const [court, setCourt] = useState(r.court == null ? '' : String(r.court));
  const [pinned, setPinned] = useState(r.pinned);
  const sentCourt = useRef(String(r.court ?? ''));

  const changeStatus = async (value) => {
    setStatus(value);
    // Confirming a waiting player is an admin override and may go past capacity.
    const ok = await run({ kind: value === 'CONFIRMED' ? 'promote' : 'demote', playerId: r.playerId });
    if (!ok) setStatus(r.status);
  };

  // A new court number moves the player and pins them there. Sent on Enter or
  // on leaving the box, not on every keystroke, and only once per value.
  const commitCourt = async () => {
    if (court === sentCourt.current) return;
    sentCourt.current = court;
    const moved = court !== '' && await run({ kind: 'move', playerId: r.playerId, court: Number(court) });
    if (!moved) { setCourt(String(r.court ?? '')); sentCourt.current = String(r.court ?? ''); }
  };

  // Ticking pins the player to the court in the box; unticking hands them
  // back to the allocator, which may then move them.
  const togglePin = async (next) => {
    if (next && court === '') {
      onMessage({ cls: 'error', text: `${r.name} is not on a court yet — type one in the Court box.` });
      return;
    }
    setPinned(next);
    const ok = await run(next
      ? { kind: 'move', playerId: r.playerId, court: Number(court) }
      : { kind: 'unpin', playerId: r.playerId });
    if (!ok) setPinned(!next);
  };

  return (
    <tr>
      <td>{r.name}</td>
      <td>{String(r.rank ?? '—')}</td>
      <td>
        <select aria-label={`Status for ${r.name}`} value={status} onChange={(e) => changeStatus(e.target.value)}>
          <option value="CONFIRMED">Confirmed</option>
          <option value="WAITLISTED">Waiting list</option>
        </select>
      </td>
      {/* Only a confirmed player has a court, so a waiting row's controls are greyed out. */}
      <td>
        <input
          type="number" min="1" style={{ width: '4rem' }} aria-label={`Court for ${r.name}`}
          disabled={!confirmed} value={court} onChange={(e) => setCourt(e.target.value)}
          onBlur={commitCourt} onKeyDown={(e) => { if (e.key === 'Enter') commitCourt(); }}
        />
      </td>
      <td>
        <input type="checkbox" aria-label={`Keep ${r.name} on their court`} disabled={!confirmed}
          checked={pinned} onChange={(e) => togglePin(e.target.checked)} />
      </td>
      <td title={new Date(r.bookedAt).toLocaleString('en-GB', { timeZone: 'Europe/London' })}>{when(r.bookedAt)}</td>
      <td><button type="button" onClick={() => run({ kind: 'remove', playerId: r.playerId })}>Remove</button></td>
    </tr>
  );
}

// ---------- sorting the roster ----------

const STATUS_ORDER = { CONFIRMED: 0, WAITLISTED: 1 };

const SORT_KEYS = {
  name: (r) => r.name.toLocaleLowerCase(),
  rank: (r) => r.rank,
  status: (r) => STATUS_ORDER[r.status] ?? 9,
  court: (r) => r.court,
  booked: (r) => r.bookedAt,
};

/**
 * The roster in the chosen order. The chosen column decides first; a missing
 * value — no rank yet, or no court because the player is waiting — always
 * sorts last, whichever way round. Ties fall back to rank, then name, so
 * "by court" reads court by court, strongest first.
 */
export function sortRoster(rows, { by, dir }) {
  const key = SORT_KEYS[by] ?? SORT_KEYS.court;
  const sign = dir === 'desc' ? -1 : 1;
  const rankThenName = (a, b) => {
    if (a.rank !== b.rank) {
      if (a.rank == null) return 1;
      if (b.rank == null) return -1;
      return a.rank - b.rank;
    }
    return a.name.localeCompare(b.name) || a.bookedAt.localeCompare(b.bookedAt);
  };
  return [...rows].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (ka !== kb) {
      if (ka == null) return 1;
      if (kb == null) return -1;
      return (ka < kb ? -1 : 1) * sign;
    }
    return rankThenName(a, b);
  });
}

function SortHeader({ id, label, sort, onSort }) {
  const active = sort.by === id;
  return (
    <th aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button type="button" className="th-sort" onClick={() => onSort(id)} title={`Sort by ${label.toLowerCase()}`}>
        {label}
        <span className="th-sort-arrow" aria-hidden="true">{active ? (sort.dir === 'asc' ? '▲' : '▼') : ''}</span>
      </button>
    </th>
  );
}

function Roster({ slotId, slot, roster, players, venues, reload }) {
  const navigate = useNavigate();
  const [message, setMessage] = useState(null);
  const [pick, setPick] = useState('');
  const [editing, setEditing] = useState(false);
  // Court, then rank, by default: the arrangement as it will be played.
  // Clicking the column already sorted by turns it round.
  const [sort, setSort] = useState({ by: 'court', dir: 'asc' });
  const changeSort = (by) => setSort((s) => ({ by, dir: s.by === by && s.dir === 'asc' ? 'desc' : 'asc' }));

  // True once the action has landed, false if it was refused.
  const run = async (body, done) => {
    try {
      const result = await post(`/manage/slots/${slotId}/roster/actions`, body);
      done?.(result);
      setMessage(null);
      reload();
      return true;
    } catch (e) {
      const detail = failed(e);
      setMessage({ cls: 'error', text: detail });
      toast(detail, 'error');
      return false;
    }
  };

  // Offered: approved members without a live place on this slot.
  const onSlot = new Set(roster.filter((r) => r.status === 'CONFIRMED' || r.status === 'WAITLISTED').map((r) => r.playerId));
  const candidates = players
    .filter((p) => p.status === 'APPROVED' && !onSlot.has(p.id))
    .sort((a, b) => a.name.localeCompare(b.name));

  const add = () => {
    const chosen = candidates.find((p) => p.id === pick);
    if (!chosen) {
      setMessage({ cls: 'error', text: 'Choose a member to add.' });
      return;
    }
    // Same rules as a member's own booking, bar the window.
    run({ kind: 'add', playerId: chosen.id }, ({ status, position }) => {
      toast(status === 'CONFIRMED'
        ? `Added ${chosen.name} — confirmed.`
        : `Added ${chosen.name} — waiting list #${position}.`, 'success');
      setPick('');
    });
  };

  // Re-prices this session for everyone who played it — even once it is over.
  // No court moves and nobody is emailed.
  // The decision a slot that closed short of numbers is waiting for. Playing
  // anyway puts everyone on one court and releases the rest; cancelling
  // emails everyone booked.
  const decide = async (decision) => {
    if (decision === 'cancel') {
      const sure = await confirmModal('Cancel this session?',
        `The session at ${slot.venueName}, ${when(slot.startsAt)} is cancelled and the ${slot.confirmed} people booked are emailed. This cannot be undone.`,
        'Cancel session');
      if (!sure) return;
    }
    try {
      await post(`/manage/slots/${slotId}/decide`, { decision });
      toast(decision === 'cancel'
        ? 'Session cancelled — everyone booked has been emailed.'
        : 'Playing anyway — everyone is on one court and has been emailed it.', 'success');
      reload();
    } catch (e) {
      const detail = failed(e);
      setMessage({ cls: 'error', text: detail });
      toast(detail, 'error');
    }
  };

  const toggleFree = async (free) => {
    try {
      await patch(`/manage/slots/${slotId}`, { free });
      toast(free ? 'This session is now free.' : 'This session is charged again.', 'success');
      reload();
    } catch (e) {
      toast(failed(e), 'error');
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="h-icon"><Labelled icon="users">{`Roster — ${when(slot.startsAt)}`}</Labelled></h2>
        <div>
          <button type="button" onClick={() => setEditing(true)}><Labelled icon="edit">Edit slot</Labelled></button>
          <button type="button" onClick={() => navigate('/admin/slots')}><Labelled icon="chevronLeft">All slots</Labelled></button>
        </div>
      </div>
      <p className="muted">
        {`${slot.confirmed}/${slot.capacity} confirmed, ${slot.courtCount} court(s), status ${slot.status}${slot.free ? ' · free session' : ''}.`}
      </p>
      {slot.status === 'UNDER_STRENGTH' && (
        <div className="decision" role="alert">
          <p>
            <strong>Short of numbers.</strong>
            {` Bookings have closed with ${slot.confirmed} confirmed, but a court needs at least ${slot.minPerCourt}. `}
            Decide before the session starts — if nobody does, it is recorded as cancelled when it ends, and nobody is charged.
          </p>
          <div className="modal-actions">
            <button type="button" onClick={() => decide('playAnyway')}>
              <Labelled icon="checkCircle">Play anyway</Labelled>
            </button>
            <button type="button" className="danger" onClick={() => decide('cancel')}>
              <Labelled icon="ban">Cancel session</Labelled>
            </button>
          </div>
        </div>
      )}
      <div className="modal-actions">
        <button type="button" onClick={() => run({ kind: 'reallocate' })}>Reallocate</button>
        <button type="button" onClick={() => run({ kind: 'clearPins' })}>Clear pins</button>
        <label className="form-check">
          <input type="checkbox" checked={slot.free} onChange={(e) => toggleFree(e.target.checked)} />
          <span>Free session</span>
        </label>
      </div>
      <div className="modal-actions">
        <FilterField icon="search">
          <MemberPicker
            members={candidates} value={pick} onChange={setPick}
            placeholder={candidates.length > 0 ? 'Type a name or email…' : 'Every approved member is already on this slot'}
          />
        </FilterField>
        <button type="button" onClick={add}><Labelled icon="plusCircle">Add player</Labelled></button>
      </div>
      <Message value={message} />
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <SortHeader id="name" label="Name" sort={sort} onSort={changeSort} />
              <SortHeader id="rank" label="Rank" sort={sort} onSort={changeSort} />
              <SortHeader id="status" label="Status" sort={sort} onSort={changeSort} />
              <SortHeader id="court" label="Court" sort={sort} onSort={changeSort} />
              <th>Pinned</th>
              <SortHeader id="booked" label="Booked" sort={sort} onSort={changeSort} />
              <th />
            </tr>
          </thead>
          <tbody>
            {sortRoster(roster, sort).map((r) => (
              <RosterRow key={`${r.playerId}|${r.status}|${r.court}|${r.pinned}`} r={r} run={run} onMessage={setMessage} />
            ))}
          </tbody>
        </table>
      </div>
      {editing && <SlotEditModal slotId={slotId} venues={venues} onClose={() => setEditing(false)} onSaved={reload} />}
    </section>
  );
}

export function RosterPage() {
  const { id } = useParams();
  const state = usePageData(() => Promise.all([
    get(`/manage/slots/${id}/roster`), get('/manage/players'), get('/manage/venues'),
  ]), [id]);
  return (
    <Gate state={state}>
      {([{ roster, ...slot }, { players }, { venues }], reload) => (
        <Roster slotId={id} slot={slot} roster={roster} players={players} venues={venues} reload={reload} />
      )}
    </Gate>
  );
}
