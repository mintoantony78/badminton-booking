import type { SlotDoc } from './types.js';
import { DEFAULT_BOOKING_RULES, slotClosesAt, slotOpensAt, type BookingRules } from './bookingRules.js';

/*
 * Every function here takes the club's booking rules (Admin → Settings). The
 * default reproduces how the club worked before they were settings, so code
 * and tests that do not pass any behave exactly as before.
 */

export function capacityOf(slot: Pick<SlotDoc, 'courtCount' | 'maxPerCourt'>): number {
  return slot.courtCount * slot.maxPerCourt;
}

/** When booking and withdrawing close, and the slot's courts are settled. */
export function cutoffAt(slot: Pick<SlotDoc, 'startsAt'>, rules: BookingRules = DEFAULT_BOOKING_RULES): string {
  return slotClosesAt(new Date(slot.startsAt), rules).toISOString();
}

export function isAfterCutoff(
  slot: Pick<SlotDoc, 'startsAt'>, now: Date, rules: BookingRules = DEFAULT_BOOKING_RULES,
): boolean {
  return now.getTime() >= new Date(cutoffAt(slot, rules)).getTime();
}

/**
 * When a slot opens for booking: in the weekly release that first reaches it.
 * A release opens a whole run of days at once, so the two ends of a slot's
 * window are set by different clocks — this one by the release, and
 * `cutoffAt` by the slot's own start.
 */
export function opensAt(slot: Pick<SlotDoc, 'startsAt'>, rules: BookingRules = DEFAULT_BOOKING_RULES): string {
  return slotOpensAt(new Date(slot.startsAt), rules).toISOString();
}

export function isBeforeOpen(
  slot: Pick<SlotDoc, 'startsAt'>, now: Date, rules: BookingRules = DEFAULT_BOOKING_RULES,
): boolean {
  return now.getTime() < new Date(opensAt(slot, rules)).getTime();
}

const OPENS_ON = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short',
});

/** "Fri 4 Sept", or "Sun 6 Sept, 09:00" when the release is not at midnight. */
export function opensOnLabel(slot: Pick<SlotDoc, 'startsAt'>, rules: BookingRules = DEFAULT_BOOKING_RULES): string {
  const at = new Date(opensAt(slot, rules));
  return OPENS_ON.format(at) + (rules.releaseTime === '00:00' ? '' : `, ${rules.releaseTime}`);
}

/** "24 hours", "1 hour", "no time". */
export function closeHoursText(rules: BookingRules = DEFAULT_BOOKING_RULES): string {
  if (rules.closeHours === 0) return 'no time';
  return `${rules.closeHours} hour${rules.closeHours === 1 ? '' : 's'}`;
}

export function validateSlotConfig(cfg: {
  courtCount: number;
  maxPerCourt: number;
  minPerCourt: number;
}): string[] {
  const errors: string[] = [];
  if (!Number.isInteger(cfg.courtCount) || cfg.courtCount < 1) {
    errors.push('courtCount must be at least 1');
  }
  if (!Number.isInteger(cfg.minPerCourt) || cfg.minPerCourt < 1) {
    errors.push('minPerCourt must be at least 1');
  }
  if (!Number.isInteger(cfg.maxPerCourt) || cfg.maxPerCourt < 1) {
    errors.push('maxPerCourt must be at least 1');
  }
  if (cfg.minPerCourt > cfg.maxPerCourt) {
    errors.push('minPerCourt must not exceed maxPerCourt');
  }
  return errors;
}
