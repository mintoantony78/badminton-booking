/**
 * Every date the app shows or computes is a London one. Calendar arithmetic is
 * done on plain YYYY-MM-DD strings in UTC, which has no DST, so no slot can be
 * pushed into a neighbouring day or week by a clock change.
 */

// en-CA formats as YYYY-MM-DD.
const londonDayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
});

/** A Date's London calendar day, YYYY-MM-DD. */
export const isoDay = (date) => londonDayFormat.format(date);

/** An ISO instant's London calendar day, YYYY-MM-DD. */
export const dayOf = (iso) => londonDayFormat.format(new Date(iso));

export function addDays(dayStr, n) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/** n days before today in London. */
export const daysAgo = (n) => addDays(isoDay(new Date()), -n);

/**
 * The club week runs Saturday to Friday, and a week opens for booking on the
 * Friday before it starts — so the week boundary is also the booking boundary.
 */
export function weekStartOf(dayStr) {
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

export function weekLabel(start) {
  const end = addDays(start, 6);
  const spansMonths = start.slice(0, 7) !== end.slice(0, 7);
  return `${labelDay(start, spansMonths)} – ${labelDay(end, true)}`;
}

/** 'Tue 17 Nov 2026' */
export const day = (iso) => new Date(iso).toLocaleDateString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
});

/** A calendar date (YYYY-MM-DD); noon UTC keeps `day` on it in London. */
export const dateText = (date) => day(`${date}T12:00:00.000Z`);

/** 'Tue 17 Nov, 18:00' */
export const when = (iso) => new Date(iso).toLocaleString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short',
  hour: '2-digit', minute: '2-digit',
});

/** 'Tue 17 Nov' */
export const shortDate = (iso) => new Date(iso).toLocaleDateString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short',
});

/** '18:00–20:00' */
export function timeRange(startsAt, endsAt) {
  const opts = { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' };
  return `${new Date(startsAt).toLocaleTimeString('en-GB', opts)}–${new Date(endsAt).toLocaleTimeString('en-GB', opts)}`;
}

/** When a slot opens: 'Sun 29 Nov', with the time added when it is not midnight ('Sun 29 Nov, 09:00'). */
export function opensLabel(iso) {
  const time = new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
  return time === '00:00' ? shortDate(iso) : `${shortDate(iso)}, ${time}`;
}

/** How many hours before its start a slot closes for booking (Admin → Settings), from the slot itself. */
export const closeHoursOf = (slot) => Math.round((Date.parse(slot.startsAt) - Date.parse(slot.cutoffAt)) / 3_600_000);

/** '24 hours', '1 hour'. */
export const hoursText = (n) => `${n} hour${n === 1 ? '' : 's'}`;
