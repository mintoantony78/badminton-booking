import { containers, readSlot, withEtagRetry, writeSlot } from '../infra/cosmos.js';
import { queueEmail } from '../infra/email.js';
import type { TemplateId } from '../emails/templates.js';
import {
  applyBooking, applyRemoval, applyWithdrawal, confirmedOf, isLive, reconcile, waitlistPosition,
  type BookingOptions, type RankOf, type ReconcileOptions, type ReconcileResult,
} from '../domain/booking.js';
import { isAfterCutoff } from '../domain/rules.js';
import type { PlayerDoc, SlotDoc } from '../domain/types.js';
import { adminEmails } from './playerService.js';

export interface QueuedEmail {
  to: string;
  template: TemplateId;
  payload: Record<string, unknown>;
}
export interface Effects { emails: QueuedEmail[] }

export async function loadPlayers(ids: string[]): Promise<Map<string, PlayerDoc>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const { resources } = await containers.players.items.query<PlayerDoc>({
    query: 'SELECT * FROM c WHERE ARRAY_CONTAINS(@ids, c.id)',
    parameters: [{ name: '@ids', value: unique }],
  }).fetchAll();
  return new Map(resources.map((p) => [p.id, p]));
}

/** Unranked players sort last; the admin sets a rank at approval so this is a safety net. */
export function rankLookup(players: Map<string, PlayerDoc>): RankOf {
  return (playerId) => players.get(playerId)?.rank ?? Number.MAX_SAFE_INTEGER;
}

function describe(slot: SlotDoc): Record<string, unknown> {
  return { venueName: slot.venueName, startsAt: slot.startsAt };
}

function courtMates(slot: SlotDoc, playerId: string, court: number, players: Map<string, PlayerDoc>): string[] {
  return slot.bookings
    .filter((b) => b.status === 'CONFIRMED' && b.court === court && b.playerId !== playerId)
    .map((b) => players.get(b.playerId))
    .filter((p): p is PlayerDoc => p !== undefined)
    // Unranked sorts last here too, matching rankLookup's fallback below.
    .sort((a, b) => (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER))
    .map((p) => `${p.name} (rank ${p.rank ?? '—'})`);
}

/**
 * Turn a reconcile into the emails the spec requires — and no others. A player
 * whose court did not change hears nothing, which is what keeps the club inside
 * Brevo's 300/day allowance.
 */
export function effectsFor(
  before: SlotDoc,
  result: ReconcileResult,
  players: Map<string, PlayerDoc>,
  admins: string[] = [],
): Effects {
  const emails: QueuedEmail[] = [];
  const after = result.slot;

  // Nothing is announced about a provisional arrangement. Before the cutoff a
  // slot is re-allocated on every booking, withdrawal and admin move, so an
  // email per change would be both wrong — those courts are not settled — and
  // far past the 300-a-day allowance the club's free Brevo tier gives it.
  // Finalisation is the one moment the club hears about its courts, and the
  // status is what marks it: reconcile writes ALLOCATED or UNDER_STRENGTH only
  // at the cutoff, or on the admin's play-anyway decision.
  if (after.status !== 'ALLOCATED' && after.status !== 'UNDER_STRENGTH') {
    return { emails };
  }

  if (result.underStrength) {
    for (const admin of admins) {
      emails.push({
        to: admin, template: 'SLOT_UNDER_STRENGTH',
        payload: { ...describe(after), confirmed: confirmedOf(after).length, minPerCourt: after.minPerCourt },
      });
    }
    return { emails };
  }

  const firstAllocation = before.status !== 'ALLOCATED' && after.status === 'ALLOCATED';
  const promoted = new Set(result.promoted);
  const moved = new Map(result.courtChanges.map((c) => [c.playerId, c.to]));

  for (const booking of after.bookings) {
    if (booking.status !== 'CONFIRMED' || booking.court === null) continue;
    const player = players.get(booking.playerId);
    if (!player) continue;

    const payload = {
      ...describe(after),
      court: booking.court,
      courtMates: courtMates(after, booking.playerId, booking.court, players),
    };

    if (promoted.has(booking.playerId)) {
      emails.push({ to: player.email, template: 'WAITLIST_PROMOTED', payload });
    } else if (firstAllocation) {
      emails.push({ to: player.email, template: 'SLOT_ALLOCATED', payload });
    } else if (moved.has(booking.playerId)) {
      emails.push({ to: player.email, template: 'COURT_CHANGED', payload });
    }
  }

  // Spec section 9: "Waitlisted players get their current position" when the
  // slot allocates. Only fires on the same trigger as SLOT_ALLOCATED above —
  // a later re-allocation that leaves a waitlisted player's position alone
  // sends nothing, matching the "only emails players whose status or court
  // number actually changed" rule that already governs COURT_CHANGED.
  //
  // Guarded on booking.status === 'WAITLISTED' (checked via isLive rather
  // than re-inlining the predicate): a player can hold a WITHDRAWN entry
  // alongside a live WAITLISTED one (spec section 6.1), and only the live
  // entry's status can ever equal 'WAITLISTED', so this can never fire twice
  // for the same player nor fire for a withdrawn entry.
  if (firstAllocation) {
    for (const booking of after.bookings) {
      if (!isLive(booking) || booking.status !== 'WAITLISTED') continue;
      const player = players.get(booking.playerId);
      if (!player) continue;
      const position = waitlistPosition(after, booking.playerId);
      if (position === null) continue;

      emails.push({
        to: player.email,
        template: 'SLOT_ALLOCATED_WAITLISTED',
        payload: { ...describe(after), position },
      });
    }
  }

  if (result.released > 0) {
    for (const admin of admins) {
      emails.push({
        to: admin, template: 'COURTS_RELEASED',
        payload: { ...describe(after), released: result.released, remaining: after.courtCount },
      });
    }
  }

  return { emails };
}

/**
 * Read the slot, apply a pure transition, reconcile, write under If-Match, and only
 * then queue the resulting emails. State commits first, always: a Brevo outage must
 * never roll a booking back.
 */
export async function mutateSlot(
  slotId: string,
  transition: (slot: SlotDoc, rankOf: RankOf, now: Date) => { slot: SlotDoc } | { error: string },
  options: ReconcileOptions = {},
  now: Date = new Date(),
): Promise<{ slot: SlotDoc } | { error: string }> {
  let before: SlotDoc | undefined;
  let reconciled: ReconcileResult | null = null;
  // Replaced on every read below; the fallback here is never actually used to
  // rank anyone — it only satisfies the type before the first read completes.
  let rankOf: RankOf = () => Number.MAX_SAFE_INTEGER;

  const written = await withEtagRetry<SlotDoc>(
    async () => {
      const doc = await readSlot(slotId);
      if (!doc) return null;
      // Players — and so rankOf — are loaded fresh from THIS read, on every
      // attempt including retries. A rankOf built once outside the loop would
      // go stale the moment a booking lands between reads: exactly the
      // concurrency withEtagRetry exists to survive, and exactly what let
      // reconcile promote the wrong player by best rank fit (spec D4).
      const players = await loadPlayers(doc.bookings.map((b) => b.playerId));
      rankOf = rankLookup(players);
      return { doc };
    },
    (doc) => {
      before = doc;
      const applied = transition(doc, rankOf, now);
      if ('error' in applied) return applied;
      reconciled = reconcile(applied.slot, rankOf, now, options);
      return reconciled.slot;
    },
    (doc, etag) => writeSlot(doc, etag),
  );

  if ('error' in written) {
    // withEtagRetry itself only ever reports this one message for a missing
    // document; translate it back to the message routes already expect.
    return written.error === 'not found' ? { error: 'slot not found' } : written;
  }
  if (reconciled === null) {
    // Unreachable by construction: `written` only succeeds once the mutate
    // callback above has run and returned a non-error slot, and that same
    // call always assigns `reconciled` first. Kept only to narrow the type
    // of `written.doc` for the return below.
    return { slot: written.doc };
  }

  const withNewcomers = await loadPlayers(written.doc.bookings.map((b) => b.playerId));
  // `before` is guaranteed assigned for the same reason `reconciled` is above.
  const { emails } = effectsFor(before!, reconciled, withNewcomers, await adminEmails());
  for (const mail of emails) {
    await queueEmail(mail.to, mail.template, mail.payload);
  }

  return { slot: written.doc };
}

/**
 * A member booking themselves or, with `byAdmin`, an admin placing them from the
 * roster. Both take a seat by the same rules; the admin's only differences are
 * the lifted booking window (applyBooking) and an email that says who booked.
 */
export async function bookSlot(
  slotId: string,
  player: PlayerDoc,
  now: Date,
  options: BookingOptions = {},
): Promise<{ status: 'CONFIRMED' | 'WAITLISTED'; position: number | null } | { error: string }> {
  let outcome: 'CONFIRMED' | 'WAITLISTED' = 'CONFIRMED';

  const result = await mutateSlot(slotId, (slot) => {
    const applied = applyBooking(slot, player.id, now, options);
    if ('error' in applied) return applied;
    outcome = applied.status;
    return { slot: applied.slot };
  }, {}, now);

  if ('error' in result) return result;

  const position = waitlistPosition(result.slot, player.id);
  await queueEmail(player.email, 'BOOKING_ACK', {
    venueName: result.slot.venueName, startsAt: result.slot.startsAt,
    status: outcome, position: position ?? 0,
    // Only an admin can book once bookings have closed, so only an admin's
    // booking carries either flag; a member's email is unchanged.
    ...(options.byAdmin ? { byAdmin: true, bookingsClosed: isAfterCutoff(result.slot, now) } : {}),
  });
  return { status: outcome, position };
}

export async function withdrawFromSlot(
  slotId: string,
  player: PlayerDoc,
  now: Date,
): Promise<{ ok: true } | { error: string }> {
  const result = await mutateSlot(slotId, (slot) => applyWithdrawal(slot, player.id, now), {}, now);
  if ('error' in result) return result;

  await queueEmail(player.email, 'WITHDRAWAL_CONFIRMED', {
    venueName: result.slot.venueName, startsAt: result.slot.startsAt,
  });
  return { ok: true };
}

export async function removeFromSlot(
  slotId: string,
  target: PlayerDoc,
  adminId: string,
  now: Date,
): Promise<{ ok: true } | { error: string }> {
  const result = await mutateSlot(slotId, (slot) => applyRemoval(slot, target.id, adminId, now), {}, now);
  if ('error' in result) return result;

  await queueEmail(target.email, 'REMOVED_BY_ADMIN', {
    venueName: result.slot.venueName, startsAt: result.slot.startsAt,
  });
  return { ok: true };
}
