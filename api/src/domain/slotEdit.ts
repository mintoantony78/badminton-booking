import { isAfterCutoff, validateSlotConfig } from './rules.js';
import { DEFAULT_BOOKING_RULES, type BookingRules } from './bookingRules.js';
import type { SlotDoc } from './types.js';

/** What an admin may change about a slot. Every field is optional. */
export interface SlotChanges {
  venueId?: string;
  venueName?: string;
  startsAt?: string;
  endsAt?: string;
  courtCount?: number;
  maxPerCourt?: number;
  minPerCourt?: number;
  free?: boolean;
}

/**
 * An admin's edit to a slot, as a pure transition — the caller reconciles
 * afterwards, so more courts or more seats fill from the waiting list and the
 * courts are re-grouped.
 *
 * A session that has taken place or been cancelled keeps its record: only
 * whether it was free can change, because that re-prices it and nothing else.
 *
 * Moving a settled slot (one the cutoff job has already allocated or found
 * under strength) to a start that is no longer inside its last 24 hours puts
 * it back to OPEN, so the cutoff job settles it again at the new time instead
 * of the slot carrying a decision made for the old one.
 */
export function applySlotEdit(
  slot: SlotDoc, changes: SlotChanges, now: Date, rules: BookingRules = DEFAULT_BOOKING_RULES,
): { slot: SlotDoc } | { error: string } {
  const terminal = slot.status === 'COMPLETED' || slot.status === 'CANCELLED';
  if (terminal) {
    const others = (Object.keys(changes) as (keyof SlotChanges)[]).filter((k) => k !== 'free' && changes[k] !== undefined);
    if (others.length > 0) {
      return { error: `this slot is ${slot.status.toLowerCase()} — only whether it was a free session can change` };
    }
  }

  const config = {
    courtCount: changes.courtCount ?? slot.courtCount,
    maxPerCourt: changes.maxPerCourt ?? slot.maxPerCourt,
    minPerCourt: changes.minPerCourt ?? slot.minPerCourt,
  };
  const errors = validateSlotConfig(config);
  if (errors.length > 0) return { error: errors.join('; ') };

  const startsAt = changes.startsAt ?? slot.startsAt;
  const endsAt = changes.endsAt ?? slot.endsAt;
  if (Date.parse(endsAt) <= Date.parse(startsAt)) return { error: 'the session must end after it starts' };

  let next: SlotDoc = {
    ...slot,
    ...config,
    startsAt,
    endsAt,
    ...(changes.venueId !== undefined ? { venueId: changes.venueId, venueName: changes.venueName ?? slot.venueName } : {}),
    ...(changes.free !== undefined ? { free: changes.free } : {}),
  };

  const settled = slot.status === 'ALLOCATED' || slot.status === 'UNDER_STRENGTH';
  if (settled && startsAt !== slot.startsAt && !isAfterCutoff(next, now, rules)) {
    next = { ...next, status: 'OPEN', allocatedAt: null };
  }
  return { slot: next };
}

/** Did the edit move the session in time or place — the things a booked player must hear about? */
export function movedSession(before: SlotDoc, after: SlotDoc): boolean {
  return before.startsAt !== after.startsAt || before.endsAt !== after.endsAt || before.venueId !== after.venueId;
}
