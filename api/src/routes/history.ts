import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { containers } from '../infra/cosmos.js';
import { requireAdmin, requireApproved } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import { outcomeOf, type HistoryOutcome } from '../domain/history.js';
import { loadPlayers } from '../services/slotService.js';
import type { BookingEntry, SlotDoc } from '../domain/types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The slots container is partitioned by /id, so every query over it fans out
 * across every slot the club has ever held. This cap is where that cost is
 * bounded. 366 rather than 365 so "the last full year" is always expressible.
 */
export const MAX_RANGE_DAYS = 366;

export interface DateRange {
  from: string;
  to: string;
}

export interface HistoryRow {
  slotId: string;
  startsAt: string;
  endsAt: string;
  venueName: string;
  bookedAt: string;
  outcome: HistoryOutcome;
  court: number | null;
  playerId: string;
}

/**
 * Validate a YYYY-MM-DD range, or fall back when both bounds are absent and a
 * fallback is offered. Supplying one bound and not the other is an error rather
 * than a half-default: a range with one end silently chosen for you is the kind
 * of thing that quietly returns the wrong rows.
 */
export function parseRange(
  from: string | null,
  to: string | null,
  fallback: DateRange | null,
  maxDays: number = MAX_RANGE_DAYS,
): { range: DateRange } | { error: string } {
  if (from === null && to === null) {
    return fallback === null ? { error: 'from and to are required' } : { range: fallback };
  }
  if (from === null || to === null) return { error: 'from and to are required' };
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
    return { error: 'from and to must be YYYY-MM-DD dates' };
  }

  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  // Date.parse silently rolls a well-shaped but impossible date such as
  // 2026-02-30 forward into the next month rather than rejecting it, so a
  // NaN check alone cannot catch it; round-tripping back to an ISO date and
  // comparing against the input can.
  if (
    Number.isNaN(start) || Number.isNaN(end)
    || new Date(start).toISOString().slice(0, 10) !== from
    || new Date(end).toISOString().slice(0, 10) !== to
  ) {
    return { error: 'from and to must be YYYY-MM-DD dates' };
  }
  if (start > end) return { error: 'from must not be after to' };

  const days = Math.round((end - start) / DAY_MS) + 1;
  if (days > maxDays) return { error: `range must not exceed ${maxDays} days` };

  return { range: { from, to } };
}

/**
 * One page of a player's own history. A player with a year of weekly sessions
 * has a couple of hundred entries; nobody reads those in one screen, and the
 * response has no business carrying them.
 */
export const PAGE_SIZE = 25;

export interface Paged<T> {
  rows: T[];
  page: number;
  pageCount: number;
  total: number;
}

/**
 * A 1-based page number, absent meaning the first.
 *
 * A malformed value is the caller's bug and is rejected; a page past the end
 * is not, because the number of pages shrinks whenever the date range narrows
 * or a slot is deleted, and a client holding page 4 of a list that now has two
 * is asking a reasonable question about a list that moved under it. `pageOf`
 * answers that one by clamping.
 */
export function parsePage(raw: string | null): { page: number } | { error: string } {
  if (raw === null) return { page: 1 };
  if (!/^[1-9]\d*$/.test(raw)) return { error: 'page must be a whole number, 1 or greater' };
  return { page: Number(raw) };
}

/**
 * Slice `rows` into the requested page, reporting the page actually served —
 * which is the requested one clamped to the last page that exists. An empty
 * list is one empty page, not zero: "page 1 of 0" is not a thing to show.
 */
export function pageOf<T>(rows: T[], wanted: number, size = PAGE_SIZE): Paged<T> {
  const pageCount = Math.max(1, Math.ceil(rows.length / size));
  const page = Math.min(wanted, pageCount);
  const start = (page - 1) * size;
  return { rows: rows.slice(start, start + size), page, pageCount, total: rows.length };
}

/** The last twelve months, used when a player asks for their history unqualified. */
export function defaultPlayerRange(now: Date): DateRange {
  const to = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - 365 * DAY_MS).toISOString().slice(0, 10);
  return { from, to };
}

/**
 * Two predicates, deliberately: endsAt establishes that the slot is past,
 * startsAt bounds the requested range, because the date a history row shows is
 * the slot's start. Cancelled slots are included — a cancelled session is part
 * of what happened.
 */
async function pastSlotsIn(range: DateRange): Promise<SlotDoc[]> {
  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: 'SELECT * FROM c WHERE c.endsAt < @now AND c.startsAt >= @from AND c.startsAt <= @to ORDER BY c.startsAt DESC',
    parameters: [
      { name: '@now', value: new Date().toISOString() },
      { name: '@from', value: `${range.from}T00:00:00.000Z` },
      { name: '@to', value: `${range.to}T23:59:59.999Z` },
    ],
  }).fetchAll();
  return resources;
}

/**
 * One row per booking entry, not per slot: a player may hold two entries on one
 * slot after withdrawing and re-booking, and both are part of their record.
 */
export function rowsFor(slots: SlotDoc[], keep: (b: BookingEntry) => boolean): HistoryRow[] {
  const rows: HistoryRow[] = [];
  for (const slot of slots) {
    for (const entry of slot.bookings) {
      if (!keep(entry)) continue;
      const outcome = outcomeOf(slot, entry);
      rows.push({
        slotId: slot.id,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        venueName: slot.venueName,
        bookedAt: entry.bookedAt,
        outcome,
        // A court number on a slot someone withdrew from is noise, so it is
        // reported only where it means something.
        court: outcome === 'PLAYED' ? entry.court : null,
        playerId: entry.playerId,
      });
    }
  }
  return rows;
}

export async function myHistory(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireApproved(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const params = new URL(req.url).searchParams;
  const parsed = parseRange(params.get('from'), params.get('to'), defaultPlayerRange(new Date()));
  if ('error' in parsed) return problem(400, parsed.error);
  const { range } = parsed;
  const wanted = parsePage(params.get('page'));
  if ('error' in wanted) return problem(400, wanted.error);

  const slots = await pastSlotsIn(range);
  // Only this player's entries, and only ever this player's: the filter is here
  // rather than in the caller so no query string can widen it.
  const mine = rowsFor(slots, (b) => b.playerId === who.id)
    .sort((a, b) => b.startsAt.localeCompare(a.startsAt) || a.bookedAt.localeCompare(b.bookedAt));

  // Page the sorted list, then shape only the rows being sent.
  const { rows, page, pageCount, total } = pageOf(mine, wanted.page);

  return json(200, {
    from: range.from,
    to: range.to,
    page,
    pageCount,
    pageSize: PAGE_SIZE,
    total,
    rows: rows.map((r) => ({
      slotId: r.slotId,
      startsAt: r.startsAt,
      endsAt: r.endsAt,
      venueName: r.venueName,
      bookedAt: r.bookedAt,
      outcome: r.outcome,
      court: r.court,
    })),
  });
}

export async function clubHistory(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const params = new URL(req.url).searchParams;
  const parsed = parseRange(params.get('from'), params.get('to'), null);
  if ('error' in parsed) return problem(400, parsed.error);
  const { range } = parsed;
  const playerId = params.get('playerId');

  const slots = await pastSlotsIn(range);
  const base = rowsFor(slots, (b) => playerId === null || b.playerId === playerId);
  const players = await loadPlayers(base.map((r) => r.playerId));

  const rows = base
    .map((r) => ({ ...r, playerName: players.get(r.playerId)?.name ?? r.playerId }))
    .sort((a, b) =>
      b.startsAt.localeCompare(a.startsAt)
      || a.playerName.localeCompare(b.playerName)
      || a.bookedAt.localeCompare(b.bookedAt));

  return json(200, { from: range.from, to: range.to, rows });
}

// `manage/`, not `admin/`: the Functions host reserves the admin prefix and
// refuses to register any route beneath it.
app.http('myHistory', { methods: ['GET'], route: 'me/history', authLevel: 'anonymous', handler: myHistory });
app.http('clubHistory', { methods: ['GET'], route: 'manage/history', authLevel: 'anonymous', handler: clubHistory });
