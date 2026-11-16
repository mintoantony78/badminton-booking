import { londonDay } from './week.js';
import { outcomeOf } from './history.js';
import type { AccountLine, PaymentMethod, RatePeriod, SlotDoc } from './types.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FAR_FUTURE = '9999-12-31';

/**
 * A real YYYY-MM-DD calendar date. Date.parse rolls a well-shaped impossible
 * date such as 2026-02-30 into March rather than rejecting it, so the parsed
 * value is turned back into a date and compared with the input.
 */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00.000Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === value;
}

const LABEL = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric',
});

/** '2026-09-01' → '1 Sept 2026'. A calendar date has no time zone, so UTC is exact. */
export function dayLabel(date: string): string {
  return LABEL.format(new Date(`${date}T00:00:00.000Z`));
}

/** The earliest period's `from`: nothing earlier is billable. */
export function billingStart(periods: RatePeriod[]): string | null {
  let earliest: string | null = null;
  for (const p of periods) if (earliest === null || p.from < earliest) earliest = p.from;
  return earliest;
}

/** The period whose dates contain `date`, both ends inclusive. */
export function periodFor(periods: RatePeriod[], date: string): RatePeriod | null {
  return periods.find((p) => p.from <= date && date <= (p.to ?? FAR_FUTURE)) ?? null;
}

function overlaps(a: RatePeriod, b: RatePeriod): boolean {
  return a.from <= (b.to ?? FAR_FUTURE) && b.from <= (a.to ?? FAR_FUTURE);
}

export interface PeriodInput {
  id?: string;
  from?: unknown;
  to?: unknown;
  pencePerHour?: unknown;
  note?: unknown;
}

export type PeriodsResult = { periods: RatePeriod[] } | { error: string; notFound?: true };

/**
 * Add a period, or replace the one with `input.id`, and return the new list —
 * or say why not. The edited period is checked against every *other* period,
 * so moving its own dates never counts as a clash with itself.
 */
export function upsertPeriod(periods: RatePeriod[], input: PeriodInput, newId: string): PeriodsResult {
  const from = input.from;
  if (!isCalendarDate(from)) return { error: 'from must be a YYYY-MM-DD date' };

  let to: string | null = null;
  if (input.to !== undefined && input.to !== null && input.to !== '') {
    if (!isCalendarDate(input.to)) return { error: 'to must be a YYYY-MM-DD date, or empty for no end' };
    to = input.to;
  }
  if (to !== null && to < from) return { error: 'to must not be before from' };

  const rate = input.pencePerHour;
  if (typeof rate !== 'number' || !Number.isSafeInteger(rate) || rate < 0) {
    return { error: 'the rate must be a whole number of pence, zero or more' };
  }

  const note = input.note ?? '';
  if (typeof note !== 'string' || note.length > 500) return { error: 'a note must be at most 500 characters' };

  if (input.id !== undefined && !periods.some((p) => p.id === input.id)) {
    return { error: 'rate period not found', notFound: true };
  }

  const next: RatePeriod = { id: input.id ?? newId, from, to, pencePerHour: rate, note };
  const others = periods.filter((p) => p.id !== next.id);
  const clash = others.find((p) => overlaps(p, next));
  if (clash) {
    // An open-ended period swallows every later date, so the useful answer is
    // what to do about it rather than the bare fact of the overlap.
    return {
      error: clash.to === null && clash.from < next.from
        ? `set an end date on the period from ${dayLabel(clash.from)} first`
        : `that period overlaps ${dayLabel(clash.from)} – ${clash.to === null ? 'onwards' : dayLabel(clash.to)}`,
    };
  }

  return { periods: [...others, next].sort((a, b) => a.from.localeCompare(b.from)) };
}

export function removePeriod(periods: RatePeriod[], id: string): PeriodsResult {
  if (!periods.some((p) => p.id === id)) return { error: 'rate period not found', notFound: true };
  return { periods: periods.filter((p) => p.id !== id) };
}

// ---------- session charges ----------

export type Pricing = 'RATE' | 'FREE' | 'NO_RATE';

export interface SessionCharge {
  playerId: string;
  slotId: string;
  date: string;
  startsAt: string;
  venueName: string;
  hours: number;
  pricing: Pricing;
  pencePerHour: number | null;
  amountPence: number;
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * Every Played entry on a finished slot since the billing start, priced at the
 * rate in force on the session's London date. Derived, never stored (spec B3):
 * anything that changes history changes these, which is the point.
 */
export function sessionCharges(slots: SlotDoc[], periods: RatePeriod[], now: Date): SessionCharge[] {
  const start = billingStart(periods);
  if (start === null) return [];

  const charges: SessionCharge[] = [];
  for (const slot of slots) {
    if (Date.parse(slot.endsAt) >= now.getTime()) continue;
    const date = londonDay(new Date(slot.startsAt));
    if (date < start) continue;

    const durationMs = Date.parse(slot.endsAt) - Date.parse(slot.startsAt);
    const hours = durationMs / HOUR_MS;
    const period = periodFor(periods, date);
    const rate = slot.free === true || period === null ? null : period.pencePerHour;
    const pricing: Pricing = slot.free === true ? 'FREE' : rate === null ? 'NO_RATE' : 'RATE';

    for (const entry of slot.bookings) {
      if (outcomeOf(slot, entry) !== 'PLAYED') continue;
      charges.push({
        playerId: entry.playerId,
        slotId: slot.id,
        date,
        startsAt: slot.startsAt,
        venueName: slot.venueName,
        hours,
        pricing,
        pencePerHour: rate,
        // Each session rounds on its own, so a statement's rows add up to its totals.
        // Integer arithmetic on the whole-millisecond duration, not floating-point
        // hours, so half-up rounding is exact (e.g. 65 min at 54p/h is 59p).
        amountPence: rate === null ? 0 : Math.floor((durationMs * rate * 2 + HOUR_MS) / (2 * HOUR_MS)),
      });
    }
  }
  return charges;
}

// ---------- totals ----------

export interface Totals {
  hours: number;
  sessionPence: number;
  itemPence: number;
  paymentPence: number;
  balancePence: number;
  noRateSessions: number;
}

/** Account lines are never bounded by the billing start: every one counts. */
export function totalsFor(charges: SessionCharge[], lines: AccountLine[]): Totals {
  let hours = 0;
  let sessionPence = 0;
  let noRateSessions = 0;
  let itemPence = 0;
  let paymentPence = 0;
  for (const c of charges) {
    hours += c.hours;
    sessionPence += c.amountPence;
    if (c.pricing === 'NO_RATE') noRateSessions += 1;
  }
  for (const l of lines) {
    if (l.kind === 'ITEM') itemPence += l.amountPence;
    else paymentPence += l.amountPence;
  }
  return {
    hours, sessionPence, itemPence, paymentPence,
    balancePence: sessionPence + itemPence - paymentPence,
    noRateSessions,
  };
}

/** One row per player id given, in that order, zeros for a player with nothing. */
export function summaries(
  playerIds: string[],
  charges: SessionCharge[],
  lines: AccountLine[],
): Array<{ playerId: string } & Totals> {
  const chargesBy = new Map<string, SessionCharge[]>();
  for (const c of charges) {
    const list = chargesBy.get(c.playerId);
    if (list) list.push(c); else chargesBy.set(c.playerId, [c]);
  }
  const linesBy = new Map<string, AccountLine[]>();
  for (const l of lines) {
    const list = linesBy.get(l.playerId);
    if (list) list.push(l); else linesBy.set(l.playerId, [l]);
  }
  return playerIds.map((playerId) => ({
    playerId,
    ...totalsFor(chargesBy.get(playerId) ?? [], linesBy.get(playerId) ?? []),
  }));
}

// ---------- statements ----------

export type StatementLine =
  | {
    type: 'SESSION'; date: string; slotId: string; startsAt: string; venueName: string;
    hours: number; pricing: Pricing; pencePerHour: number | null; amountPence: number;
  }
  | {
    type: 'ITEM'; id: string; date: string; label: string | null; amountPence: number; note: string;
    createdBy: string; createdAt: string; updatedBy: string | null; updatedAt: string | null;
  }
  | {
    type: 'PAYMENT'; id: string; date: string; method: PaymentMethod | null; amountPence: number; note: string;
    createdBy: string; createdAt: string; updatedBy: string | null; updatedAt: string | null;
  };

export interface RangeTotals {
  from: string;
  to: string;
  hours: number;
  sessionPence: number;
  itemPence: number;
  paymentPence: number;
}

const TYPE_ORDER = { SESSION: 0, ITEM: 1, PAYMENT: 2 } as const;

/**
 * A total order — newest date first; on one date sessions, then items, then
 * payments; then the latest start or creation first; then the id — so no line
 * moves between pages when a statement is read again.
 */
export function compareLines(a: StatementLine, b: StatementLine): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  if (a.type !== b.type) return TYPE_ORDER[a.type] - TYPE_ORDER[b.type];
  const aAt = a.type === 'SESSION' ? a.startsAt : a.createdAt;
  const bAt = b.type === 'SESSION' ? b.startsAt : b.createdAt;
  if (aAt !== bAt) return aAt < bAt ? 1 : -1;
  const aKey = a.type === 'SESSION' ? a.slotId : a.id;
  const bKey = b.type === 'SESSION' ? b.slotId : b.id;
  return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
}

function sessionLine(c: SessionCharge): StatementLine {
  return {
    type: 'SESSION', date: c.date, slotId: c.slotId, startsAt: c.startsAt, venueName: c.venueName,
    hours: c.hours, pricing: c.pricing, pencePerHour: c.pencePerHour, amountPence: c.amountPence,
  };
}

function accountLine(l: AccountLine): StatementLine {
  const common = {
    id: l.id, date: l.date, amountPence: l.amountPence, note: l.note,
    createdBy: l.createdBy, createdAt: l.createdAt, updatedBy: l.updatedBy, updatedAt: l.updatedAt,
  };
  return l.kind === 'ITEM'
    ? { type: 'ITEM', label: l.label, ...common }
    : { type: 'PAYMENT', method: l.method, ...common };
}

/**
 * One player's statement: totals over everything, and — when a range is given —
 * only the lines dated inside it, with subtotals for the range alone. The
 * balance never changes with the range (spec B1).
 */
export function statement(
  charges: SessionCharge[],
  lines: AccountLine[],
  range: { from: string; to: string } | null,
): { totals: Totals; range: RangeTotals | null; lines: StatementLine[] } {
  const inRange = (date: string): boolean => range === null || (range.from <= date && date <= range.to);
  const shownCharges = charges.filter((c) => inRange(c.date));
  const shownLines = lines.filter((l) => inRange(l.date));

  let rangeTotals: RangeTotals | null = null;
  if (range !== null) {
    const t = totalsFor(shownCharges, shownLines);
    rangeTotals = {
      from: range.from, to: range.to, hours: t.hours,
      sessionPence: t.sessionPence, itemPence: t.itemPence, paymentPence: t.paymentPence,
    };
  }

  return {
    totals: totalsFor(charges, lines),
    range: rangeTotals,
    lines: [...shownCharges.map(sessionLine), ...shownLines.map(accountLine)].sort(compareLines),
  };
}

// ---------- account-line rules ----------

export const PAYMENT_METHODS: readonly PaymentMethod[] = ['CASH', 'BANK_TRANSFER', 'CARD', 'OTHER'];

/**
 * A bulk item's line id is `${batchId}_${playerId}`, so the batch id is part of
 * a Cosmos document id and must not carry `/`, `\`, `?` or `#`.
 */
export const BATCH_ID = /^batch_[A-Za-z0-9-]{8,64}$/;

export interface LineFields {
  kind?: unknown;
  date?: unknown;
  amountPence?: unknown;
  label?: unknown;
  method?: unknown;
  note?: unknown;
}

/** Why these fields cannot make an account line, or null if they can (spec §3.2). */
export function lineError(fields: LineFields): string | null {
  const { kind, date, amountPence: amount, label, method, note } = fields;
  if (kind !== 'ITEM' && kind !== 'PAYMENT') return 'kind must be ITEM or PAYMENT';
  if (!isCalendarDate(date)) return 'date must be a YYYY-MM-DD date';
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) {
    return 'amountPence must be a whole number of pence';
  }

  if (kind === 'ITEM') {
    if (amount === 0) return 'an item needs an amount that is not zero';
    if (typeof label !== 'string' || label.trim() === '') return 'an item needs a label';
    if (label.trim().length > 80) return 'a label must be at most 80 characters';
    if (method !== undefined && method !== null) return 'an item has no payment method';
  } else {
    if (amount <= 0) return 'a payment must be more than zero';
    if (!PAYMENT_METHODS.includes(method as PaymentMethod)) {
      return `method must be one of ${PAYMENT_METHODS.join(', ')}`;
    }
    if (label !== undefined && label !== null) return 'a payment has no label';
  }

  if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 500)) {
    return 'a note must be at most 500 characters';
  }
  return null;
}
