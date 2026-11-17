import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { failed, get, post } from '../lib/api.js';
import { addDays, dayOf, opensLabel, shortDate, timeRange, weekLabel, weekStartOf } from '../lib/dates.js';
import { usePageData } from '../lib/hooks.js';
import { isActiveAdmin, useSession } from '../session.jsx';
import { Icon, Labelled } from '../components/Icon.jsx';
import { BusyButton, FilterField, Gate } from '../components/common.jsx';
import { toast } from '../components/Toasts.jsx';

/** What the pill on a card says, for this viewer. */
export function cardState(slot, booking, now = Date.now()) {
  if (slot.status === 'CANCELLED') return { key: 'cancelled', text: 'Cancelled' };
  if (booking?.yourStatus === 'CONFIRMED') {
    // Courts are grouped as soon as one court's worth of players has booked,
    // but re-grouped on every change until bookings close — so a place is
    // "booked" until the cutoff and only "confirmed" after it.
    const settled = slot.cutoffAt && now >= Date.parse(slot.cutoffAt);
    const short = slot.status === 'UNDER_STRENGTH' ? ' — short of numbers' : '';
    return settled ? { key: 'confirmed', text: `Confirmed${short}` } : { key: 'booked', text: `Booked${short}` };
  }
  if (booking?.yourStatus === 'WAITLISTED') return { key: 'waiting', text: `Waiting #${booking.waitlistPosition}` };
  // The booking window, both ends — before "full", because a slot you cannot
  // act on yet is not offering you its waiting list either.
  if (slot.opensAt && now < Date.parse(slot.opensAt)) return { key: 'soon', text: `Opens ${opensLabel(slot.opensAt)}` };
  if (slot.cutoffAt && now >= Date.parse(slot.cutoffAt)) return { key: 'closed', text: 'Booking closed' };
  if (slot.confirmed >= slot.capacity) return { key: 'full', text: 'Full — join waiting list' };
  return { key: 'open', text: 'Book' };
}

const PILL_ICON = {
  booked: 'bookmark',
  confirmed: 'checkCircle',
  waiting: 'hourglass',
  cancelled: 'xCircle',
  soon: 'clock',
  closed: 'lock',
  open: 'plusCircle',
  full: 'ban',
};

function MetaLine({ icon, children }) {
  return <div className="slot-meta"><Labelled icon={icon}>{children}</Labelled></div>;
}

/**
 * The card's state once a booking has gone through. The slot is re-read
 * rather than assembled here: the booking may have grouped the courts, and
 * the court and the people on it are decided server-side. If that read fails
 * the booking still happened, so fall back to what the POST returned — a card
 * still offering "Book" for a slot you have just booked would mislead.
 */
async function stateAfterBooking(slot, result) {
  try {
    const fresh = await get(`/slots/${slot.id}`);
    return { slot: fresh, booking: fresh };
  } catch {
    return {
      slot,
      booking: {
        yourStatus: result?.status ?? 'CONFIRMED',
        yourCourt: null,
        courtMates: [],
        waitlistPosition: result?.position ?? null,
      },
    };
  }
}

function SlotCard({ row, onChange }) {
  const navigate = useNavigate();
  const { slot, booking } = row;
  const state = cardState(slot, booking);
  // Only the two states with something to do become buttons; the rest are status.
  const actionable = booking === undefined && (state.key === 'open' || state.key === 'full');

  const book = async () => {
    try {
      const result = await post(`/slots/${slot.id}/book`);
      const next = await stateAfterBooking(slot, result);
      const where = `${slot.venueName}, ${shortDate(slot.startsAt)}`;
      toast(result?.status === 'WAITLISTED'
        ? `On the waiting list${result.position ? ` at #${result.position}` : ''} — ${where}.`
        : `Booked — ${where}.`, 'success');
      onChange(next);
    } catch (e) {
      // The pill goes back to offering the booking; the toast carries the reason.
      toast(failed(e), 'error');
    }
  };

  // Where a head-count would be: the court you are on and the people on it —
  // never how full the slot is, and never anyone else's court.
  const court = booking?.yourCourt
    ? `Court ${booking.yourCourt}${booking.courtMates?.length ? ` · ${booking.courtMates.map((m) => m.name).join(', ')}` : ''}`
    : null;

  return (
    <article className={`slot-card slot-${state.key}`} onClick={() => navigate(`/slots/${slot.id}`)}>
      <div className="slot-when"><Labelled icon="calendar" iconClass="icon-lg">{shortDate(slot.startsAt)}</Labelled></div>
      <MetaLine icon="clock">{timeRange(slot.startsAt, slot.endsAt)}</MetaLine>
      <MetaLine icon="mapPin">{slot.venueName}</MetaLine>
      {court && <MetaLine icon="users">{court}</MetaLine>}
      {actionable
        ? (
          // style.css selects `button.pill`, so the tag itself is the hook.
          <BusyButton
            className={`pill pill-${state.key}`} icon={PILL_ICON[state.key]} label={state.text}
            busyLabel={state.key === 'open' ? 'Booking…' : 'Joining…'} onAction={book}
          />
        )
        : <span className={`pill pill-${state.key}`}><Labelled icon={PILL_ICON[state.key]}>{state.text}</Labelled></span>}
    </article>
  );
}

async function loadSlots() {
  const [{ slots, visibleUntil }, { bookings }] = await Promise.all([get('/slots'), get('/me/bookings')]);
  // /slots omits cancelled slots; /me/bookings does not. Merging on id keeps a
  // cancelled slot visible to the person who booked it.
  const byId = new Map(slots.map((s) => [s.id, { slot: s, booking: undefined }]));
  for (const b of bookings) byId.set(b.id, { slot: byId.get(b.id)?.slot ?? b, booking: b });
  const rows = [...byId.values()].sort((a, b) => a.slot.startsAt.localeCompare(b.slot.startsAt));
  return { rows, visibleUntil };
}

/** A step out of the window is not offered: the arrow is disabled, and says why. */
function Stepper({ label, icon, target, blocked }) {
  const navigate = useNavigate();
  return (
    <button
      type="button" onClick={() => navigate(`/?week=${target}`)} disabled={blocked} aria-label={label}
      title={blocked ? `${label} — slots further ahead are not open to view yet` : label}
    >
      <Icon name={icon} />
    </button>
  );
}

function SlotsView({ initialRows, visibleUntil }) {
  const { me } = useSession();
  const [params] = useSearchParams();
  const [rows, setRows] = useState(initialRows);
  const [venue, setVenue] = useState('');
  const [show, setShow] = useState('all');

  // Members see as far as the club's next booking release reaches (Admin →
  // Settings; the API says how far) and no further; an admin, who runs the
  // calendar, steps through all of it.
  const thisWeek = weekStartOf(dayOf(new Date().toISOString()));
  const lastWeek = isActiveAdmin(me) || !visibleUntil
    ? null
    : [thisWeek, weekStartOf(dayOf(new Date(Date.parse(visibleUntil) - 1).toISOString()))].sort()[1];
  const weekParam = params.get('week') ?? '';
  const asked = /^\d{4}-\d{2}-\d{2}$/.test(weekParam) ? weekStartOf(weekParam) : thisWeek;
  // A hand-typed ?week= outside the window snaps back rather than showing an
  // empty grid the arrows cannot explain.
  const start = lastWeek === null ? asked : [thisWeek, asked, lastWeek].sort()[1];
  const end = addDays(start, 6);

  const inWeek = rows.filter((row) => {
    const d = dayOf(row.slot.startsAt);
    return d >= start && d <= end;
  });
  // Venue options come from every loaded slot, so paging between weeks does
  // not silently change what you can filter by.
  const venues = [...new Set(rows.map((row) => row.slot.venueName))].sort();
  const visible = inWeek.filter(({ slot, booking }) => {
    if (venue && slot.venueName !== venue) return false;
    if (show === 'mine') return booking !== undefined;
    if (show === 'open') return booking === undefined && slot.status !== 'CANCELLED' && slot.confirmed < slot.capacity;
    return true;
  });

  const replaceRow = (id, next) => setRows((all) => all.map((r) => (r.slot.id === id ? next : r)));

  // No wrapping panel: the banner is one object and each card another.
  return (
    <div>
      <h2>Upcoming slots</h2>
      <div className="banner">
        <div className="weeknav">
          <Stepper label="Previous week" icon="chevronLeft" target={addDays(start, -7)}
            blocked={lastWeek !== null && start <= thisWeek} />
          <span className="weeklabel"><Labelled icon="calendar">{weekLabel(start)}</Labelled></span>
          <Stepper label="Next week" icon="chevronRight" target={addDays(start, 7)}
            blocked={lastWeek !== null && start >= lastWeek} />
        </div>
        <div className="filters">
          <FilterField icon="mapPin">
            <select value={venue} onChange={(e) => setVenue(e.target.value)}>
              <option value="">All venues</option>
              {venues.map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </FilterField>
          <FilterField icon="filter">
            <select value={show} onChange={(e) => setShow(e.target.value)}>
              <option value="all">All slots</option>
              <option value="mine">My bookings</option>
              <option value="open">Available to book</option>
            </select>
          </FilterField>
        </div>
      </div>
      <div className="slot-grid">
        {visible.length === 0
          // Two empty states, two remedies: another week, or a wider filter.
          ? <p className="muted">{inWeek.length === 0 ? 'No slots this week.' : 'No slots match these filters.'}</p>
          : visible.map((row) => (
            <SlotCard key={row.slot.id} row={row} onChange={(next) => replaceRow(row.slot.id, next)} />
          ))}
      </div>
    </div>
  );
}

export function SlotsPage() {
  const state = usePageData(loadSlots);
  return <Gate state={state}>{({ rows, visibleUntil }) => <SlotsView initialRows={rows} visibleUntil={visibleUntil} />}</Gate>;
}
