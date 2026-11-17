import { toSqlTime } from '../infra/db.js';
import { findSlots, HAS_PLAYER, readSlot } from '../infra/slots.js';
import { requireApproved } from '../infra/auth.js';
import { json, problem, route, type HttpRequest, type HttpResponseInit } from '../infra/http.js';
import { capacityOf, cutoffAt, opensAt } from '../domain/rules.js';
import { DEFAULT_BOOKING_RULES, memberHorizon, type BookingRules } from '../domain/bookingRules.js';
import { loadBookingRules } from '../infra/settings.js';
import { confirmedOf, isLive, waitlistOf, waitlistPosition } from '../domain/booking.js';
import { loadPlayers } from '../services/slotService.js';
import type { PlayerDoc, SlotDoc } from '../domain/types.js';

export function slotSummary(slot: SlotDoc, rules: BookingRules = DEFAULT_BOOKING_RULES) {
  return {
    id: slot.id,
    venueId: slot.venueId,
    venueName: slot.venueName,
    startsAt: slot.startsAt,
    endsAt: slot.endsAt,
    capacity: capacityOf(slot),
    confirmed: confirmedOf(slot).length,
    waiting: waitlistOf(slot).length,
    status: slot.status,
    cutoffAt: cutoffAt(slot, rules),
    opensAt: opensAt(slot, rules),
  };
}

/**
 * How far ahead a member may look: to the end of the window the next weekly
 * release will open (Admin → Settings). Slots in it that have not opened yet
 * say when they will; nothing further out is theirs to plan around. An admin
 * needs the rest of the calendar to run the club, so the limit is theirs alone.
 */
export function withinMemberHorizon(slot: Pick<SlotDoc, 'startsAt'>, now: Date, rules: BookingRules): boolean {
  return Date.parse(slot.startsAt) < memberHorizon(now, rules).getTime();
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
  rules: BookingRules = DEFAULT_BOOKING_RULES,
) {
  const mine = slot.bookings.find((b) => b.playerId === viewer.id && isLive(b));
  const mates = matesOn(slot, viewer.id, mine?.court ?? null, players);

  const base = {
    ...slotSummary(slot, rules),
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
  const resources = await findSlots("s.ends_at >= ? AND s.status != 'CANCELLED'", [toSqlTime(now.toISOString())]);

  // The release window is applied here rather than in the query: it is worked
  // out on the London calendar, which the stored instants only meet through
  // domain/week.
  const rules = await loadBookingRules();
  const isAdmin = auth.player.isAdmin && auth.player.status === 'APPROVED';
  const horizon = memberHorizon(now, rules);
  const visible = isAdmin ? resources : resources.filter((s) => withinMemberHorizon(s, now, rules));

  // visibleUntil tells the page how far its week arrows may go; null for an
  // admin, who may step through the whole calendar.
  return json(200, {
    slots: visible.map((slot) => slotSummary(slot, rules)),
    visibleUntil: isAdmin ? null : horizon.toISOString(),
  });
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
  return json(200, slotDetailFor(slot, who, players, includeRoster, await loadBookingRules()));
}

export async function myBookings(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireApproved(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const resources = await findSlots(`s.ends_at >= ? AND ${HAS_PLAYER}`, [toSqlTime(new Date().toISOString()), who.id]);
  const rules = await loadBookingRules();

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
    ...slotSummary(row.slot, rules),
    yourStatus: row.booking!.status,
    yourCourt: row.booking!.court,
    courtMates: matesOn(row.slot, who.id, row.booking!.court, players),
    waitlistPosition: waitlistPosition(row.slot, who.id),
  }));

  return json(200, { bookings: mine });
}

route('GET', 'slots', listSlots);
route('GET', 'slots/:id', getSlot);
route('GET', 'me/bookings', myBookings);
