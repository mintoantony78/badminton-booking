import type { SlotDoc } from './types.js';
import { weekOpensAt } from './week.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export function capacityOf(slot: Pick<SlotDoc, 'courtCount' | 'maxPerCourt'>): number {
  return slot.courtCount * slot.maxPerCourt;
}

export function cutoffAt(slot: Pick<SlotDoc, 'startsAt'>): string {
  return new Date(new Date(slot.startsAt).getTime() - DAY_MS).toISOString();
}

export function isAfterCutoff(slot: Pick<SlotDoc, 'startsAt'>, now: Date): boolean {
  return now.getTime() >= new Date(cutoffAt(slot)).getTime();
}

/**
 * When a slot opens for booking: a day before its own week begins, which is
 * 00:00 London on the Friday of the week before.
 *
 * A week's slots therefore all open together, on the same Friday, rather than
 * each on its own schedule — the whole week goes up for booking at once, and
 * the two ends of a slot's window are set by different clocks: this one by the
 * week, and `cutoffAt` by the slot's own start.
 */
export function opensAt(slot: Pick<SlotDoc, 'startsAt'>): string {
  return weekOpensAt(new Date(slot.startsAt)).toISOString();
}

export function isBeforeOpen(slot: Pick<SlotDoc, 'startsAt'>, now: Date): boolean {
  return now.getTime() < new Date(opensAt(slot)).getTime();
}

const OPENS_ON = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short',
});

/** "Fri 4 Sep" — the day the slot's week opens, for a message that says when. */
export function opensOnLabel(slot: Pick<SlotDoc, 'startsAt'>): string {
  return OPENS_ON.format(new Date(opensAt(slot)));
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
