/**
 * The club week, and the London calendar it is counted in.
 *
 * A week runs Saturday to Friday. Nothing else in the API needed a calendar
 * before this — every stored time is an instant, and instants need no timezone
 * — but a week boundary is a wall-clock idea: the week turns over at midnight
 * in London, which is 23:00 UTC for the seven months of BST. Computing it in
 * UTC would open bookings an hour early for half the year and put a Friday
 * evening slot in the wrong week for anything seeded in that last hour.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Saturday. Sunday = 0, as `Date.getUTCDay` counts. */
const WEEK_STARTS_ON = 6;

const AS_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
});

const AS_PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', hour12: false,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});

/** The London calendar date an instant falls on, as YYYY-MM-DD. */
export function londonDay(at: Date): string {
  return AS_DAY.format(at);
}

/**
 * London's offset from UTC at `at`, in milliseconds: 0 in winter, an hour in
 * summer. Read by asking what London's clock says and treating that reading as
 * though it were UTC — the gap between the two is the offset.
 */
function offsetAt(at: Date): number {
  const parts: Record<string, string> = {};
  for (const p of AS_PARTS.formatToParts(at)) parts[p.type] = p.value;
  const asIfUtc = Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    // Some ICU builds render midnight as hour 24 rather than 0.
    Number(parts.hour) % 24, Number(parts.minute), Number(parts.second),
  );
  // The formatter has no milliseconds, so neither may the instant it is
  // compared against, or every offset comes out a few hundred ms short.
  return asIfUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The instant at which a London calendar date begins.
 *
 * Found by guessing with the offset in force at the same wall clock read as
 * UTC, then correcting once with the offset actually in force at the guess —
 * which matters on the two nights a year when those differ. Britain changes
 * clocks at 01:00 GMT, never at midnight, so no local midnight is skipped or
 * repeated and the second pass always lands.
 */
export function londonMidnight(day: string): Date {
  const naive = Date.parse(`${day}T00:00:00.000Z`);
  const guess = naive - offsetAt(new Date(naive));
  return new Date(naive - offsetAt(new Date(guess)));
}

/** Calendar arithmetic on the date string, so no clock change can shift a day. */
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1));
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/** The Saturday on or before `day` — the first day of the week it belongs to. */
export function weekStartDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const dow = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1)).getUTCDay();
  return addDays(day, -((dow - WEEK_STARTS_ON + 7) % 7));
}

/** The club week containing an instant, as its first and last London dates. */
export function weekOf(at: Date): { start: string; end: string } {
  const start = weekStartDay(londonDay(at));
  return { start, end: addDays(start, 6) };
}

/**
 * When the week containing `at` opened for booking: midnight London on the
 * Saturday it starts, less a day — so the Friday before it, from 00:00.
 */
export function weekOpensAt(at: Date): Date {
  return new Date(londonMidnight(weekStartDay(londonDay(at))).getTime() - DAY_MS);
}

/**
 * The instant a London wall-clock time occurs on a London date, e.g. 09:00 on
 * 2026-11-22. Found the same way as londonMidnight: guess with the offset in
 * force at that reading taken as UTC, then correct once with the offset at
 * the guess. A time inside the hour the clocks skip in spring has no London
 * instant; it resolves to an hour later, which is what a clock does.
 */
export function londonInstant(day: string, time: string): Date {
  const [h, m] = time.split(':').map(Number);
  const naive = Date.parse(`${day}T00:00:00.000Z`) + ((h ?? 0) * 60 + (m ?? 0)) * 60_000;
  const guess = naive - offsetAt(new Date(naive));
  return new Date(naive - offsetAt(new Date(guess)));
}

/** The weekday of a London calendar date: Sunday 0 … Saturday 6. */
export function weekdayOf(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1)).getUTCDay();
}
