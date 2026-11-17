import { transaction } from '../infra/db.js';
import { readSlot, writeSlot } from '../infra/slots.js';
import { loadPlayers } from '../infra/players.js';
import { queueEmail } from '../infra/email.js';
import type { TemplateId } from '../emails/templates.js';
import {
  applyBooking, applyRemoval, applyWithdrawal, confirmedOf, isLive, reconcile, waitlistPosition,
  type BookingOptions, type RankOf, type ReconcileOptions, type ReconcileResult,
} from '../domain/booking.js';
import { isAfterCutoff } from '../domain/rules.js';
import type { BookingRules } from '../domain/bookingRules.js';
import { loadBookingRules } from '../infra/settings.js';
import type { PlayerDoc, SlotDoc } from '../domain/types.js';
import { adminEmails } from './playerService.js';

export interface QueuedEmail {
  to: string;
  template: TemplateId;
  payload: Record<string, unknown>;
}
export interface Effects { emails: QueuedEmail[] }

export { loadPlayers };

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
 * Lock the slot row, apply a pure transition, reconcile, write it back and
 * queue the resulting emails — all in one transaction, so a concurrent
 * booking waits for this one rather than overwriting it, and the emails exist
 * if and only if the change they describe does.
 *
 * `extraPlayerIds` names players not yet on the slot whose rank the
 * allocator needs — the person booking, above all. Without it a newcomer
 * would be ranked last for the reconcile of their own booking.
 *
 * Leave `now` unset for anything a member does: it is then read once the
 * lock is held, so bookings are stamped in the order they actually land. A
 * time taken before waiting for the lock would let a request that queued
 * behind another be stamped earlier than it, and jump it on the waiting list.
 */
export async function mutateSlot(
  slotId: string,
  transition: (slot: SlotDoc, rankOf: RankOf, now: Date, rules: BookingRules) => { slot: SlotDoc } | { error: string },
  options: ReconcileOptions = {},
  now?: Date,
  extraPlayerIds: string[] = [],
): Promise<{ slot: SlotDoc; at: Date; rules: BookingRules } | { error: string }> {
  return transaction(async (conn) => {
    const before = await readSlot(slotId, conn, true);
    if (!before) return { error: 'slot not found' };
    const at = now ?? new Date();

    // Loaded inside the lock, so no booking can land between reading the
    // ranks and allocating by them (spec D4).
    const players = await loadPlayers([...before.bookings.map((b) => b.playerId), ...extraPlayerIds], conn);
    const rankOf = rankLookup(players);

    // The club's booking window, read inside the same transaction so the
    // transition and the reconcile after it judge the cutoff by the same rules.
    const rules = await loadBookingRules(conn);
    const applied = transition(before, rankOf, at, rules);
    if ('error' in applied) return applied;
    const reconciled: ReconcileResult = reconcile(applied.slot, rankOf, at, { ...options, rules });
    await writeSlot(reconciled.slot, conn);

    const { emails } = effectsFor(before, reconciled, players, await adminEmails());
    for (const mail of emails) {
      await queueEmail(mail.to, mail.template, mail.payload, conn);
    }
    return { slot: reconciled.slot, at, rules };
  });
}

/**
 * A member booking themselves or, with `byAdmin`, an admin placing them from the
 * roster. Both take a seat by the same rules; the admin's only differences are
 * the lifted booking window (applyBooking) and an email that says who booked.
 */
export async function bookSlot(
  slotId: string,
  player: PlayerDoc,
  now?: Date,
  options: BookingOptions = {},
): Promise<{ status: 'CONFIRMED' | 'WAITLISTED'; position: number | null } | { error: string }> {
  let outcome: 'CONFIRMED' | 'WAITLISTED' = 'CONFIRMED';

  const result = await mutateSlot(slotId, (slot, _rankOf, at, rules) => {
    const applied = applyBooking(slot, player.id, at, { ...options, rules });
    if ('error' in applied) return applied;
    outcome = applied.status;
    return { slot: applied.slot };
  }, {}, now, [player.id]);

  if ('error' in result) return result;

  const position = waitlistPosition(result.slot, player.id);
  await queueEmail(player.email, 'BOOKING_ACK', {
    venueName: result.slot.venueName, startsAt: result.slot.startsAt,
    status: outcome, position: position ?? 0, closeHours: result.rules.closeHours,
    // Only an admin can book once bookings have closed, so only an admin's
    // booking carries either flag; a member's email is unchanged.
    ...(options.byAdmin ? { byAdmin: true, bookingsClosed: isAfterCutoff(result.slot, result.at, result.rules) } : {}),
  });
  return { status: outcome, position };
}

export async function withdrawFromSlot(
  slotId: string,
  player: PlayerDoc,
  now?: Date,
): Promise<{ ok: true } | { error: string }> {
  const result = await mutateSlot(slotId, (slot, _rankOf, at, rules) => applyWithdrawal(slot, player.id, at, rules), {}, now);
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
  now?: Date,
): Promise<{ ok: true } | { error: string }> {
  const result = await mutateSlot(slotId, (slot, _rankOf, at) => applyRemoval(slot, target.id, adminId, at), {}, now);
  if ('error' in result) return result;

  await queueEmail(target.email, 'REMOVED_BY_ADMIN', {
    venueName: result.slot.venueName, startsAt: result.slot.startsAt,
  });
  return { ok: true };
}
