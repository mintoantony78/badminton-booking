import { get, post, del, ApiError } from '/api.js';
import { el, navigate, whoami } from '/app.js';
import { icon } from '/icons.js';
import { toast } from '/toast.js';

const when = (iso) => new Date(iso).toLocaleString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short',
  hour: '2-digit', minute: '2-digit',
});

// A slot's calendar date as London sees it. en-CA gives YYYY-MM-DD.
const londonDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
});
const dayOf = (iso) => londonDay.format(new Date(iso));

// All week arithmetic is on plain calendar dates in UTC, which has no DST, so
// no slot can be pushed into a neighbouring week by a clock change.
function addDays(dayStr, n) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

// The club week runs Saturday to Friday, and a week opens for booking on the
// Friday before it starts — so the week boundary is also the booking boundary,
// and both ends of it are the same Friday.
function weekStartOf(dayStr) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return addDays(dayStr, -((t.getUTCDay() + 1) % 7)); // Sat = 0 … Fri = 6
}

function labelDay(dayStr, withMonth) {
  return new Date(`${dayStr}T12:00:00Z`).toLocaleDateString('en-GB', {
    timeZone: 'UTC', weekday: 'short', day: 'numeric',
    ...(withMonth ? { month: 'short' } : {}),
  });
}

function weekLabel(start) {
  const end = addDays(start, 6);
  const spansMonths = start.slice(0, 7) !== end.slice(0, 7);
  return `${labelDay(start, spansMonths)} – ${labelDay(end, true)}`;
}

const openingDay = (iso) => new Date(iso).toLocaleDateString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short',
});

export function cardState(slot, booking, now = Date.now()) {
  if (slot.status === 'CANCELLED') return { key: 'cancelled', dot: true, text: 'Cancelled' };
  if (booking?.yourStatus === 'CONFIRMED') {
    // Held, then fixed. Courts are grouped as soon as one court's worth of
    // players has booked, but they are re-grouped on every change until
    // bookings close — so a place is "booked" until the cutoff and only
    // "confirmed" after it. The court itself has a row of its own.
    const settled = slot.cutoffAt && now >= Date.parse(slot.cutoffAt);
    const short = slot.status === 'UNDER_STRENGTH' ? ' — short of numbers' : '';
    return settled
      ? { key: 'confirmed', dot: true, text: `Confirmed${short}` }
      : { key: 'booked', dot: true, text: `Booked${short}` };
  }
  if (booking?.yourStatus === 'WAITLISTED') {
    return { key: 'waiting', dot: true, text: `Waiting #${booking.waitlistPosition}` };
  }
  // The booking window, both ends. These come before "full", because a slot you
  // cannot act on yet is not offering you its waiting list either — and the
  // whole week opens at once, so the date is the same on every card in it.
  if (slot.opensAt && now < Date.parse(slot.opensAt)) {
    return { key: 'soon', dot: false, text: `Opens ${openingDay(slot.opensAt)}` };
  }
  if (slot.cutoffAt && now >= Date.parse(slot.cutoffAt)) {
    return { key: 'closed', dot: false, text: 'Booking closed' };
  }
  if (slot.confirmed >= slot.capacity) {
    return { key: 'full', dot: false, text: 'Full — join waiting list' };
  }
  return { key: 'open', dot: false, text: 'Book' };
}

const timeRange = (slot) => {
  const opts = { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' };
  return `${new Date(slot.startsAt).toLocaleTimeString('en-GB', opts)}–`
    + `${new Date(slot.endsAt).toLocaleTimeString('en-GB', opts)}`;
};

const dateLine = (slot) => new Date(slot.startsAt).toLocaleDateString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short',
});

// The icon that leads each pill. The dot it replaces marked a state involving
// you or the slot's cancellation; the icon says which state, so it carries
// more than the dot did while the words still carry the meaning outright.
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

const metaLine = (name, text) =>
  el('div', { class: 'slot-meta' }, icon(name), el('span', {}, text));

const failed = (e) => (e instanceof ApiError ? e.detail : String(e));

/**
 * Put a button into its in-flight state and hand back the undo.
 *
 * Only the contents change, so nothing jumps under the pointer while the
 * request is out, and `disabled` makes a second click impossible rather than
 * merely unwise: two POSTs to /book race each other through the same ETag
 * retry loop, and the loser comes back as a 409 the person never caused.
 */
function busy(button, label) {
  const restore = [...button.childNodes];
  button.disabled = true;
  button.replaceChildren(icon('spinner', 'icon-spin'), el('span', {}, label));
  return () => {
    button.disabled = false;
    button.replaceChildren(...restore);
  };
}

/**
 * The row state a card should show once a booking has gone through.
 *
 * Re-read the slot rather than assembling it here: a booking can be the fourth
 * on the slot, which groups the courts, and the court and the people on it are
 * decided server-side. If that read fails the booking still happened, so fall
 * back to what the POST itself returned — a card still offering "Book" for a
 * slot you have just booked is the one outcome that would actually mislead.
 * The fallback names no court, because at that point we do not know of one.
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

async function bookFromCard(row, card, button, busyLabel) {
  const undo = busy(button, busyLabel);
  try {
    const result = await post(`/slots/${row.slot.id}/book`);
    // The row is mutated, not just the DOM: the grid is rebuilt from these rows
    // every time a filter changes, so a redraw from stale data would put the
    // "Book" pill back on a slot that is already booked.
    Object.assign(row, await stateAfterBooking(row.slot, result));
    const where = `${row.slot.venueName}, ${dateLine(row.slot)}`;
    toast(result?.status === 'WAITLISTED'
      ? `On the waiting list${result.position ? ` at #${result.position}` : ''} — ${where}.`
      : `Booked — ${where}.`, 'success');
    card.replaceWith(slotCard(row));
  } catch (e) {
    // The pill goes back to offering the booking it failed to make; the toast
    // is the only place the reason appears, which is why it outlives a success.
    toast(failed(e), 'error');
    undo();
  }
}

function slotCard(row) {
  const { slot, booking } = row;
  const state = cardState(slot, booking);

  // Where the head-count used to be. A member sees the court they are on and
  // the people on it — never how full the slot is, and never anyone else's
  // court. Nothing sits here until there is a court to name.
  const court = booking?.yourCourt
    ? metaLine('users', `Court ${booking.yourCourt}`
        + (booking.courtMates?.length ? ` · ${booking.courtMates.map((m) => m.name).join(', ')}` : ''))
    : null;

  // Booking happens here rather than on a page of its own: the pill that
  // reports the state becomes the control that changes it, so a slot is one
  // thing to look at instead of two. Only the two states with something to do
  // become buttons — the rest stay plain status.
  const actionable = booking === undefined && (state.key === 'open' || state.key === 'full');

  const pill = el(actionable ? 'button' : 'span', {
    // No extra class for the actionable case: style.css selects it as
    // `button.pill`, so the element's own tag is the hook.
    class: `pill pill-${state.key}`,
    ...(actionable ? { type: 'button' } : {}),
  }, icon(PILL_ICON[state.key]), el('span', {}, state.text));

  const card = el('article', {
    class: `slot-card slot-${state.key}`,
    onclick: () => navigate(`/slots/${slot.id}`),
  },
    el('div', { class: 'slot-when' }, icon('calendar', 'icon-lg'), el('span', {}, dateLine(slot))),
    metaLine('clock', timeRange(slot)),
    metaLine('mapPin', slot.venueName),
    court,
    pill);

  if (actionable) {
    pill.addEventListener('click', (event) => {
      // The card behind the pill opens the slot's page; the pill must do one
      // thing or the other, never both.
      event.stopPropagation();
      bookFromCard(row, card, pill, state.key === 'open' ? 'Booking…' : 'Joining…');
    });
  }
  return card;
}

export async function slotsPage() {
  const [{ slots }, { bookings }] = await Promise.all([get('/slots'), get('/me/bookings')]);

  // /slots omits cancelled slots; /me/bookings does not. Merging on id keeps a
  // cancelled slot visible to the person who booked it, which an earlier design
  // decision requires and a backend test pins.
  const byId = new Map(slots.map((s) => [s.id, { slot: s, booking: undefined }]));
  for (const b of bookings) {
    const existing = byId.get(b.id);
    byId.set(b.id, { slot: existing?.slot ?? b, booking: b });
  }
  const all = [...byId.values()].sort((a, b) => a.slot.startsAt.localeCompare(b.slot.startsAt));

  // Members see this week and next, and no further: nothing beyond that is
  // theirs to plan around, since a week cannot even be booked until the Friday
  // before it starts. An admin runs the calendar and steps through all of it.
  const viewer = whoami();
  const unlimited = viewer?.isAdmin === true && viewer?.status === 'APPROVED';
  const thisWeek = weekStartOf(dayOf(new Date().toISOString()));
  const lastWeek = unlimited ? null : addDays(thisWeek, 7);

  const weekParam = new URLSearchParams(location.search).get('week');
  const asked = /^\d{4}-\d{2}-\d{2}$/.test(weekParam ?? '')
    ? weekStartOf(weekParam)
    : thisWeek;
  // A hand-typed ?week= outside the window snaps back rather than showing an
  // empty grid the arrows cannot explain.
  const start = lastWeek === null
    ? asked
    : [thisWeek, asked, lastWeek].sort()[1];
  const end = addDays(start, 6);

  const inWeek = all.filter((row) => {
    const d = dayOf(row.slot.startsAt);
    return d >= start && d <= end;
  });

  // Venue options come from every loaded slot, not just this week's, so that
  // paging between weeks does not silently change what you can filter by.
  const venues = [...new Set(all.map((row) => row.slot.venueName))].sort();
  const venue = el('select', {}, el('option', { value: '' }, 'All venues'),
    ...venues.map((v) => el('option', { value: v }, v)));
  const show = el('select', {},
    el('option', { value: 'all' }, 'All slots'),
    el('option', { value: 'mine' }, 'My bookings'),
    el('option', { value: 'open' }, 'Available to book'));

  // Each select is paired with the icon that names it, which is what lets the
  // banner hold both filters on one row without a text label above each.
  const field = (iconName, control) =>
    el('label', { class: 'field' }, icon(iconName), control);

  const grid = el('div', { class: 'slot-grid' });

  const draw = () => {
    const visible = inWeek.filter(({ slot, booking }) => {
      if (venue.value && slot.venueName !== venue.value) return false;
      if (show.value === 'mine') return booking !== undefined;
      if (show.value === 'open') {
        return booking === undefined && slot.status !== 'CANCELLED' && slot.confirmed < slot.capacity;
      }
      return true;
    });

    if (visible.length === 0) {
      // The two empty states have different remedies — page to another week, or
      // widen the filter — so they must not share a message.
      grid.replaceChildren(el('p', { class: 'muted' },
        inWeek.length === 0 ? 'No slots this week.' : 'No slots match these filters.'));
      return;
    }
    grid.replaceChildren(...visible.map((row) => slotCard(row)));
  };

  venue.addEventListener('change', draw);
  show.addEventListener('change', draw);
  draw();

  // No wrapping panel: the banner is one object and each card is another, so
  // the page reads as a row of slots rather than as a box of boxes.
  // A step out of the two-week window is not offered rather than refused on
  // arrival: the arrow that would take you nowhere is disabled, and says why.
  const stepper = (label, iconName, target, blocked) => {
    const button = el('button', {
      onclick: () => navigate(`/?week=${target}`),
      title: blocked ? `${label} — members see this week and next` : label,
      'aria-label': label,
    }, icon(iconName));
    button.disabled = blocked;
    return button;
  };

  return el('div', {},
    el('h2', {}, 'Upcoming slots'),
    el('div', { class: 'banner' },
      el('div', { class: 'weeknav' },
        stepper('Previous week', 'chevronLeft', addDays(start, -7),
          lastWeek !== null && start <= thisWeek),
        el('span', { class: 'weeklabel' }, icon('calendar'), el('span', {}, weekLabel(start))),
        stepper('Next week', 'chevronRight', addDays(start, 7),
          lastWeek !== null && start >= lastWeek)),
      el('div', { class: 'filters' }, field('mapPin', venue), field('filter', show))),
    grid);
}

export async function slotDetailPage(id) {
  const slot = await get(`/slots/${id}`);
  const message = el('p', { class: 'muted' }, '');

  // The same in-flight-then-report cycle the cards use. This page does re-render
  // afterwards, because a confirmation can change the court and the people on
  // it — the button's own label would only tell half of that story.
  const action = (iconName, label, busyLabel, fn, announce) => {
    const button = el('button', {}, icon(iconName), el('span', {}, label));
    button.addEventListener('click', async () => {
      const undo = busy(button, busyLabel);
      message.className = 'muted';
      message.textContent = '';
      try {
        const result = await fn();
        toast(announce(result), 'success');
        navigate(`/slots/${id}`);
      } catch (e) {
        const detail = failed(e);
        toast(detail, 'error');
        message.className = 'error';
        message.textContent = detail;
        undo();
      }
    });
    return button;
  };

  // The same window the cards obey. A button that the server is certain to
  // refuse is worse than no button: it reads as an offer.
  const now = Date.now();
  const notYet = slot.opensAt && now < Date.parse(slot.opensAt);
  const shut = slot.cutoffAt && now >= Date.parse(slot.cutoffAt);

  const actions = [];
  if (!slot.yourStatus && (notYet || shut)) {
    actions.push(el('p', { class: 'muted notice' }, icon(notYet ? 'clock' : 'lock'), el('span', {},
      notYet
        ? ` Booking opens ${openingDay(slot.opensAt)}, when the week does.`
        : ' Booking closed — a slot can be booked up to 24 hours before it starts.')));
  } else if (!slot.yourStatus) {
    actions.push(action('plusCircle', 'Book this slot', 'Booking…',
      () => post(`/slots/${id}/book`),
      (r) => (r?.status === 'WAITLISTED'
        ? `On the waiting list${r.position ? ` at #${r.position}` : ''} — ${slot.venueName}.`
        : `Booked — ${slot.venueName}.`)));
  } else if (shut) {
    actions.push(el('p', { class: 'muted notice' }, icon('lock'), el('span', {},
      ' Withdrawals closed — this slot starts in less than 24 hours.')));
  } else {
    actions.push(action('undo', 'Withdraw', 'Withdrawing…',
      () => del(`/slots/${id}/booking`),
      () => `Withdrawn from ${slot.venueName}, ${when(slot.startsAt)}.`));
  }

  // Booked until bookings close, confirmed after — the same split the cards
  // make, and for the same reason: until the cutoff the courts still move.
  const settled = slot.cutoffAt && now >= Date.parse(slot.cutoffAt);
  const held = settled ? 'confirmed' : 'booked';
  const yours = slot.yourStatus === 'CONFIRMED'
    ? slot.yourCourt
      ? `You are ${held} on court ${slot.yourCourt}.`
        + (settled ? '' : ' Courts can still change until bookings close.')
      : `You are ${held}. Courts are set once ${slot.minPerCourt} players have booked.`
    : slot.yourStatus === 'WAITLISTED' ? `You are number ${slot.waitlistPosition} on the waiting list.`
    : 'You have not booked this slot.';

  const mates = slot.courtMates.length
    ? el('div', { class: 'card' }, el('h3', {}, `On your court`),
        el('ul', {}, slot.courtMates.map((m) => el('li', {}, `${m.name} (rank ${m.rank ?? '—'})`))))
    : null;

  // This page keeps its panel: it is prose and a couple of controls, which
  // need a surface behind them, unlike the list's self-contained cards.
  return el('div', { class: 'panel' },
    el('h2', {}, `${slot.venueName} — ${when(slot.startsAt)}`),
    el('div', { class: 'slot-meta' }, icon('users'), el('span', {},
      `${slot.courtCount} court${slot.courtCount === 1 ? '' : 's'}.`)),
    el('div', { class: 'slot-meta' }, icon('clock'), el('span', {},
      `Withdrawals close ${when(slot.cutoffAt)}.`)),
    el('p', {}, yours),
    el('div', {}, actions),
    message,
    mates);
}
