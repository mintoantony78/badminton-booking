import { get, post, patch, ApiError } from '/api.js';
import { el, navigate } from '/app.js';
import { icon } from '/icons.js';
import { memberPicker } from '/member-picker.js';
import { toast } from '/toast.js';

const when = (iso) => new Date(iso).toLocaleString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short',
  hour: '2-digit', minute: '2-digit',
});

const failed = (e) => (e instanceof ApiError ? e.detail : String(e));

const field = (label, control) =>
  el('label', { class: 'form-field' }, el('span', { class: 'form-label' }, label), control);

export async function slotsPage(reload) {
  // An admin sees every week here, not just the two a member may book, which is
  // the whole point of this page: slots are created before their week opens.
  const [{ slots }, { venues }] = await Promise.all([get('/slots'), get('/manage/venues')]);
  const message = el('p', { class: 'muted' }, '');

  const venue = el('select', {}, ...venues.map((v) => el('option', { value: v.id }, v.name)));
  const startsAt = el('input', { type: 'datetime-local' });
  const endsAt = el('input', { type: 'datetime-local' });
  const courts = el('input', { type: 'number', min: '1', value: '2' });
  // Blank means "use the server default (5)" — only sent when the admin
  // actually types something, so the field can express the API's optional
  // maxPerCourt without forcing every slot creation to state it.
  const maxPerCourt = el('input', { type: 'number', min: '1', placeholder: '5' });
  const free = el('input', { type: 'checkbox' });

  // new Date('').toISOString() throws `RangeError: Invalid time value`, which the
  // catch below would then print at the admin verbatim — raw JS internals for what
  // is just an empty field. Validate first and say which field is missing.
  const isoOf = (value) => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  };

  const create = el('button', {
    type: 'button',
    onclick: async () => {
      const start = isoOf(startsAt.value);
      const end = isoOf(endsAt.value);
      if (start === null || end === null) {
        message.className = 'error';
        message.textContent = start === null && end === null
          ? 'Enter both a start and an end date and time.'
          : `Enter a valid ${start === null ? 'start' : 'end'} date and time.`;
        return;
      }
      if (!venue.value) {
        message.className = 'error';
        message.textContent = 'Add a venue first — a slot has to be somewhere.';
        return;
      }
      try {
        await post('/manage/slots', {
          venueId: venue.value,
          startsAt: start,
          endsAt: end,
          courtCount: Number(courts.value),
          ...(maxPerCourt.value ? { maxPerCourt: Number(maxPerCourt.value) } : {}),
          free: free.checked,
        });
        toast(`Slot created — ${when(start)}.`, 'success');
        reload();
      } catch (e) {
        const detail = failed(e);
        message.className = 'error';
        message.textContent = detail;
        toast(detail, 'error');
      }
    },
  }, icon('plusCircle'), el('span', {}, 'Create slot'));

  const rows = slots.map((s) => el('tr', {},
    el('td', {}, when(s.startsAt)), el('td', {}, s.venueName),
    el('td', {}, `${s.confirmed}/${s.capacity}`), el('td', {}, s.status),
    el('td', {}, el('button', {
      type: 'button', class: 'row-action', onclick: () => navigate(`/admin/slots/${s.id}`),
    }, icon('users'), el('span', {}, 'Roster')))));

  return el('section', { class: 'card' },
    el('div', { class: 'card-head' },
      el('h2', { class: 'h-icon' }, icon('calendar'), el('span', {}, 'Slots'))),
    el('div', { class: 'form-grid' },
      field('Venue', venue), field('Starts', startsAt), field('Ends', endsAt),
      field('Courts', courts), field('Max per court', maxPerCourt),
      el('label', { class: 'form-field form-check' }, free, el('span', {}, 'Free session'))),
    el('div', { class: 'modal-actions' }, create),
    message,
    el('div', { class: 'table-scroll' }, el('table', {}, el('thead', {}, el('tr', {},
      el('th', {}, 'When'), el('th', {}, 'Venue'), el('th', {}, 'Booked'),
      el('th', {}, 'Status'), el('th', {}, ''))), el('tbody', {}, rows))));
}

export async function rosterPage(slotId, reload) {
  const [{ roster, ...slot }, { players }] = await Promise.all([
    get(`/manage/slots/${slotId}/roster`), get('/manage/players'),
  ]);
  const message = el('p', { class: 'muted' }, '');

  // Resolves true once the action has landed, false if it was refused, so a
  // control that changed ahead of the server can put itself back.
  const run = async (body, done) => {
    try {
      const result = await post(`/manage/slots/${slotId}/roster/actions`, body);
      done?.(result);
      reload();
      return true;
    } catch (e) {
      const detail = failed(e);
      message.className = 'error';
      message.textContent = detail;
      toast(detail, 'error');
      return false;
    }
  };

  // Offered: approved members without a live place on this slot. The API
  // refuses anyone else as well; this only keeps the list to people it accepts.
  const onSlot = new Set(roster
    .filter((r) => r.status === 'CONFIRMED' || r.status === 'WAITLISTED')
    .map((r) => r.playerId));
  const candidates = players
    .filter((p) => p.status === 'APPROVED' && !onSlot.has(p.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  const pick = memberPicker({
    members: candidates,
    placeholder: candidates.length > 0
      ? 'Type a name or email…'
      : 'Every approved member is already on this slot',
  });
  const add = el('button', {
    type: 'button',
    onclick: () => {
      const chosen = candidates.find((p) => p.id === pick.value);
      if (!chosen) {
        message.className = 'error';
        message.textContent = 'Choose a member to add.';
        return;
      }
      // Same rules as a member's own booking, bar the window: a full slot puts
      // them on the waiting list, and Promote is still the way to seat them.
      run({ kind: 'add', playerId: chosen.id }, ({ status, position }) => toast(
        status === 'CONFIRMED'
          ? `Added ${chosen.name} — confirmed.`
          : `Added ${chosen.name} — waiting list #${position}.`,
        'success'));
    },
  }, icon('plusCircle'), el('span', {}, 'Add player'));

  // Each control acts the moment it changes, like every other roster control.
  // One the server refuses is put back the way it was, so a row never shows a
  // state the slot is not in.
  const rows = roster.map((r) => {
    const confirmed = r.status === 'CONFIRMED';
    // Only a confirmed player has a court, so a waitlisted row shows its court
    // controls greyed out rather than live ones that could only fail.
    const inactive = confirmed ? {} : { disabled: '' };

    const status = el('select', { 'aria-label': `Status for ${r.name}` },
      el('option', { value: 'CONFIRMED', ...(confirmed ? { selected: '' } : {}) }, 'Confirmed'),
      el('option', { value: 'WAITLISTED', ...(confirmed ? {} : { selected: '' }) }, 'Waiting list'));
    // Confirming a waiting player is an admin override and may go past
    // capacity. Moving someone to the waiting list frees a seat for whoever
    // fits it best — which is that same player straight back if nobody else
    // is waiting.
    status.addEventListener('change', async () => {
      const kind = status.value === 'CONFIRMED' ? 'promote' : 'demote';
      if (!(await run({ kind, playerId: r.playerId }))) status.value = r.status;
    });

    const court = el('input', {
      type: 'number', min: '1', value: r.court ?? '', style: 'width:4rem',
      'aria-label': `Court for ${r.name}`, ...inactive,
    });
    // A new court number moves the player and pins them there. `change` fires
    // on Enter or on leaving the box, not on every keystroke.
    court.addEventListener('change', async () => {
      const moved = court.value !== ''
        && await run({ kind: 'move', playerId: r.playerId, court: Number(court.value) });
      if (!moved) court.value = r.court ?? '';
    });

    const pinned = el('input', {
      type: 'checkbox', 'aria-label': `Keep ${r.name} on their court`,
      ...(r.pinned ? { checked: '' } : {}), ...inactive,
    });
    // Ticking pins the player to the court in the box — their current one,
    // unless another has been typed. Unticking hands them back to the
    // allocator, which may then move them.
    pinned.addEventListener('change', async () => {
      if (pinned.checked && court.value === '') {
        pinned.checked = false;
        message.className = 'error';
        message.textContent = `${r.name} is not on a court yet — type one in the Court box.`;
        return;
      }
      const ok = await run(pinned.checked
        ? { kind: 'move', playerId: r.playerId, court: Number(court.value) }
        : { kind: 'unpin', playerId: r.playerId });
      if (!ok) pinned.checked = !pinned.checked;
    });

    return el('tr', {},
      el('td', {}, r.name), el('td', {}, String(r.rank ?? '—')), el('td', {}, status),
      el('td', {}, court), el('td', {}, pinned),
      el('td', {},
        el('button', { type: 'button', onclick: () => run({ kind: 'remove', playerId: r.playerId }) }, 'Remove')));
  });

  // Re-prices this session for everyone who played it — even once it is over.
  // editSlot never reconciles, so no court moves and nobody is emailed.
  const freeToggle = el('input', { type: 'checkbox', ...(slot.free ? { checked: '' } : {}) });
  freeToggle.addEventListener('change', async () => {
    try {
      await patch(`/manage/slots/${slotId}`, { free: freeToggle.checked });
      toast(freeToggle.checked ? 'This session is now free.' : 'This session is charged again.', 'success');
      reload();
    } catch (e) {
      freeToggle.checked = !freeToggle.checked;
      toast(failed(e), 'error');
    }
  });

  return el('section', { class: 'card' },
    el('div', { class: 'card-head' },
      el('h2', { class: 'h-icon' }, icon('users'), el('span', {}, `Roster — ${when(slot.startsAt)}`)),
      el('button', { type: 'button', onclick: () => navigate('/admin/slots') },
        icon('chevronLeft'), el('span', {}, 'All slots'))),
    el('p', { class: 'muted' },
      `${slot.confirmed}/${slot.capacity} confirmed, ${slot.courtCount} court(s), status ${slot.status}`
      + `${slot.free ? ' · free session' : ''}.`),
    el('div', { class: 'modal-actions' },
      el('button', { type: 'button', onclick: () => run({ kind: 'reallocate' }) }, 'Reallocate'),
      el('button', { type: 'button', onclick: () => run({ kind: 'clearPins' }) }, 'Clear pins'),
      el('label', { class: 'form-check' }, freeToggle, el('span', {}, 'Free session'))),
    el('div', { class: 'modal-actions' },
      el('label', { class: 'field' }, icon('search'), pick), add),
    message,
    el('div', { class: 'table-scroll' }, el('table', {}, el('thead', {}, el('tr', {},
      el('th', {}, 'Name'), el('th', {}, 'Rank'), el('th', {}, 'Status'),
      el('th', {}, 'Court'), el('th', {}, 'Pinned'), el('th', {}, ''))), el('tbody', {}, rows))));
}
