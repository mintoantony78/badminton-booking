import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { containers, readSlot } from '../infra/cosmos.js';
import { requireApproved } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import { capacityOf, cutoffAt, opensAt } from '../domain/rules.js';
import { addDays, londonDay, weekOf } from '../domain/week.js';
import { confirmedOf, isLive, waitlistOf, waitlistPosition } from '../domain/booking.js';
import { loadPlayers } from '../services/slotService.js';
import type { PlayerDoc, SlotDoc } from '../domain/types.js';

export function slotSummary(slot: SlotDoc) {
  return {
    id: slot.id,
    venueName: slot.venueName,
    startsAt: slot.startsAt,
    endsAt: slot.endsAt,
    capacity: capacityOf(slot),
    confirmed: confirmedOf(slot).length,
    waiting: waitlistOf(slot).length,
    status: slot.status,
    cutoffAt: cutoffAt(slot),
    opensAt: opensAt(slot),
  };
}

/**
 * The two weeks a member may look at: the one in progress and the one after
 * it. Nothing further out is theirs to plan around — next week's slots cannot
 * even be booked until the Friday before it starts — and an admin needs the
 * rest of the calendar to run the club, so the limit is theirs alone.
 */
export function visibleWeeks(now: Date): { from: string; to: string } {
  const { start } = weekOf(now);
  return { from: start, to: addDays(start, 13) };
}

export function withinVisibleWeeks(slot: Pick<SlotDoc, 'startsAt'>, now: Date): boolean {
  const day = londonDay(new Date(slot.startsAt));
  const { from, to } = visibleWeeks(now);
  return day >= from && day <= to;
}

export interface CourtMate { name: string; rank: number | null }

/**
 * The other players on one court, strongest first.
 *
 * A member sees the court they are on and nobody else's — so this is called
 * with the viewer's own court, never with a court number from a request. Names
 * and ranks only; the full roster stays behind the admin guard on getSlot.
 *
 * Structured rather than pre-formatted, because two views want different
 * amounts of it: the slot card names the people, the detail page names them
 * with their ranks.
 */
export function matesOn(
  slot: SlotDoc,
  playerId: string,
  court: number | null,
  players: Map<string, PlayerDoc>,
): CourtMate[] {
  if (court === null) return [];
  return slot.bookings
    .filter((b) => b.status === 'CONFIRMED' && b.court === court && b.playerId !== playerId)
    .map((b) => players.get(b.playerId))
    .filter((p): p is PlayerDoc => p !== undefined)
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
    .map((p) => ({ name: p.name, rank: p.rank }));
}

export function slotDetailFor(
  slot: SlotDoc,
  viewer: PlayerDoc,
  players: Map<string, PlayerDoc>,
  includeRoster: boolean,
) {
  const mine = slot.bookings.find((b) => b.playerId === viewer.id && isLive(b));
  const mates = matesOn(slot, viewer.id, mine?.court ?? null, players);

  const base = {
    ...slotSummary(slot),
    courtCount: slot.courtCount,
    maxPerCourt: slot.maxPerCourt,
    minPerCourt: slot.minPerCourt,
    courtsReleased: slot.courtsReleased,
    yourStatus: mine?.status ?? null,
    yourCourt: mine?.court ?? null,
    waitlistPosition: waitlistPosition(slot, viewer.id),
    courtMates: mates,
  };

  if (!includeRoster) return base;

  return {
    ...base,
    // editSlot never reconciles, so toggling this — even on a finished slot —
    // moves no courts and sends no email; it only re-prices the session.
    free: slot.free === true,
    roster: slot.bookings
      .filter(isLive)
      .map((b) => ({
        playerId: b.playerId,
        name: players.get(b.playerId)?.name ?? b.playerId,
        rank: players.get(b.playerId)?.rank ?? null,
        status: b.status,
        court: b.court,
        pinned: b.pinned,
        bookedAt: b.bookedAt,
      })),
  };
}

/**
 * Approved members only. `requirePlayer` would be enough to prove the session
 * resolves, but a DEACTIVATED or REJECTED player keeps a valid cookie for its
 * 30-day life and deactivation does not clear their bookings — so under the
 * weaker guard they went on reading other members' names and ranks through
 * `courtMates` (spec section 7 gives a pending player their own status, not the
 * roster). /api/me is the one route that stays status-free, deliberately: that
 * is where a player who is not approved finds out why.
 */
export async function listSlots(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireApproved(req);
  if ('response' in auth) return auth.response;

  const now = new Date();
  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: 'SELECT * FROM c WHERE c.endsAt >= @now AND c.status != "CANCELLED" ORDER BY c.startsAt ASC',
    parameters: [{ name: '@now', value: now.toISOString() }],
  }).fetchAll();

  // The week window is applied here rather than in the query: the boundary is a
  // London date, and the stored times are instants, so the two only line up
  // through the calendar conversion in domain/week.
  const isAdmin = auth.player.isAdmin && auth.player.status === 'APPROVED';
  const visible = isAdmin ? resources : resources.filter((s) => withinVisibleWeeks(s, now));

  return json(200, { slots: visible.map(slotSummary) });
}

/** Approved members only, for the reason given on listSlots above. */
export async function getSlot(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireApproved(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const slot = await readSlot(req.params.id ?? '');
  if (!slot) return problem(404, 'slot not found');

  // The roster is admin-only data, so that is checked here, from this call's own
  // guard result, rather than inferred from viewer.isAdmin inside slotDetailFor
  // (I1): a deactivated or rejected admin still has isAdmin: true on their
  // player document. requireApproved above now also rejects those viewers
  // outright; the status test is kept so no caller of slotDetailFor inherits
  // roster permission implicitly from whichever guard happens to precede it.
  const includeRoster = who.isAdmin && who.status === 'APPROVED';

  const players = await loadPlayers(slot.bookings.map((b) => b.playerId));
  return json(200, slotDetailFor(slot, who, players, includeRoster));
}

export async function myBookings(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireApproved(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: 'SELECT * FROM c WHERE c.endsAt >= @now ORDER BY c.startsAt ASC',
    parameters: [{ name: '@now', value: new Date().toISOString() }],
  }).fetchAll();

  const rows = resources
    .map((slot) => ({
      slot,
      booking: slot.bookings.find((b) => b.playerId === who.id && isLive(b)),
    }))
    .filter((row) => row.booking !== undefined);

  // One query for every court-mate on every slot the viewer is booked on: the
  // card names them, and a lookup per slot would be a lookup per card.
  const mateIds = rows.flatMap((row) =>
    row.booking!.court === null
      ? []
      : row.slot.bookings
          .filter((b) => b.status === 'CONFIRMED' && b.court === row.booking!.court)
          .map((b) => b.playerId),
  );
  const players = await loadPlayers(mateIds);

  const mine = rows.map((row) => ({
    ...slotSummary(row.slot),
    yourStatus: row.booking!.status,
    yourCourt: row.booking!.court,
    courtMates: matesOn(row.slot, who.id, row.booking!.court, players),
    waitlistPosition: waitlistPosition(row.slot, who.id),
  }));

  return json(200, { bookings: mine });
}

app.http('listSlots', { methods: ['GET'], route: 'slots', authLevel: 'anonymous', handler: listSlots });
app.http('getSlot', { methods: ['GET'], route: 'slots/{id}', authLevel: 'anonymous', handler: getSlot });
app.http('myBookings', { methods: ['GET'], route: 'me/bookings', authLevel: 'anonymous', handler: myBookings });
