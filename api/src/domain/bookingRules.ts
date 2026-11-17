import { addDays, londonDay, londonInstant, weekdayOf } from './week.js';

/**
 * The club's booking window, set by an admin under Admin → Settings.
 *
 * Booking opens in a weekly release: every `releaseWeekday` at `releaseTime`
 * (London), every slot starting in the next `windowDays` days becomes
 * bookable, and nothing more opens until the following week's release.
 * Booking — and withdrawing — closes `closeHours` before each slot starts;
 * that same moment is when its courts are confirmed and unneeded ones released.
 */
export interface BookingRules {
  /** Sunday 0 … Saturday 6. */
  releaseWeekday: number;
  /** 'HH:MM', 24-hour, London time. */
  releaseTime: string;
  windowDays: number;
  closeHours: number;
}

/**
 * Exactly how the club worked before these were settings: each Saturday–Friday
 * week opened at midnight on the Friday before it (a Friday release covering
 * that Friday and the eight days to the next Saturday), and closed 24 hours
 * before each slot.
 */
export const DEFAULT_BOOKING_RULES: BookingRules = {
  releaseWeekday: 5,
  releaseTime: '00:00',
  windowDays: 8,
  closeHours: 24,
};

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/** Release windows shorter than a week would leave some days never bookable. */
export const MIN_WINDOW_DAYS = 7;
export const MAX_WINDOW_DAYS = 60;
export const MAX_CLOSE_HOURS = 336;

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Admin input → rules, or the reason it cannot be. Partial input keeps `current` for what is missing. */
export function validateBookingRules(
  input: Record<string, unknown>,
  current: BookingRules = DEFAULT_BOOKING_RULES,
): { rules: BookingRules } | { error: string } {
  const next = {
    releaseWeekday: input.releaseWeekday ?? current.releaseWeekday,
    releaseTime: input.releaseTime ?? current.releaseTime,
    windowDays: input.windowDays ?? current.windowDays,
    closeHours: input.closeHours ?? current.closeHours,
  };
  if (!Number.isInteger(next.releaseWeekday) || (next.releaseWeekday as number) < 0 || (next.releaseWeekday as number) > 6) {
    return { error: 'the release day must be a day of the week' };
  }
  if (typeof next.releaseTime !== 'string' || !TIME_RE.test(next.releaseTime)) {
    return { error: 'the release time must be a 24-hour time like 09:00' };
  }
  if (!Number.isInteger(next.windowDays) || (next.windowDays as number) < MIN_WINDOW_DAYS || (next.windowDays as number) > MAX_WINDOW_DAYS) {
    return { error: `booking must open between ${MIN_WINDOW_DAYS} and ${MAX_WINDOW_DAYS} days ahead — fewer than 7 would leave some days never bookable` };
  }
  if (!Number.isInteger(next.closeHours) || (next.closeHours as number) < 0 || (next.closeHours as number) > MAX_CLOSE_HOURS) {
    return { error: `booking must close between 0 and ${MAX_CLOSE_HOURS} hours before the start` };
  }
  if ((next.closeHours as number) >= (next.windowDays as number) * 24) {
    return { error: 'booking would close before it opens — close it fewer hours before the start, or open more days ahead' };
  }
  return { rules: next as BookingRules };
}

/** The weekly release on or before `at`, as its London date and instant. */
export function releaseOnOrBefore(at: Date, rules: BookingRules): { day: string; at: Date } {
  let day = londonDay(at);
  day = addDays(day, -((weekdayOf(day) - rules.releaseWeekday + 7) % 7));
  let instant = londonInstant(day, rules.releaseTime);
  if (instant.getTime() > at.getTime()) {
    day = addDays(day, -7);
    instant = londonInstant(day, rules.releaseTime);
  }
  return { day, at: instant };
}

/** Where a release's window ends: `windowDays` later, at the same London time. */
function windowEndOf(releaseDay: string, rules: BookingRules): Date {
  return londonInstant(addDays(releaseDay, rules.windowDays), rules.releaseTime);
}

/**
 * When a slot opens for booking: the earliest weekly release whose window
 * reaches past the slot's start. The latest release on or before the start
 * always qualifies (a window is at least a week long), and windows only get
 * shorter-reaching going back, so the search stops at the first that falls short.
 */
export function slotOpensAt(startsAt: Date, rules: BookingRules): Date {
  const latest = releaseOnOrBefore(startsAt, rules);
  let opens = latest.at;
  for (let k = 1; k <= Math.ceil(rules.windowDays / 7) + 1; k++) {
    const day = addDays(latest.day, -7 * k);
    if (startsAt.getTime() >= windowEndOf(day, rules).getTime()) break;
    opens = londonInstant(day, rules.releaseTime);
  }
  return opens;
}

/** When booking and withdrawing close for a slot, and its courts are settled. */
export function slotClosesAt(startsAt: Date, rules: BookingRules): Date {
  return new Date(startsAt.getTime() - rules.closeHours * 3_600_000);
}

/**
 * How far ahead a member may look: up to the end of the window the next
 * release will open. Slots in it that have not opened yet show when they will.
 */
export function memberHorizon(now: Date, rules: BookingRules): Date {
  const next = addDays(releaseOnOrBefore(now, rules).day, 7);
  return windowEndOf(next, rules);
}
