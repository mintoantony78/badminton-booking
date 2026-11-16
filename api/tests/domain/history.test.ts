import { describe, it, expect } from 'vitest';
import { outcomeOf } from '../../src/domain/history.js';
import type { BookingStatus, SlotStatus } from '../../src/domain/types.js';

const on = (slotStatus: SlotStatus, bookingStatus: BookingStatus) =>
  outcomeOf({ status: slotStatus }, { status: bookingStatus });

describe('outcomeOf', () => {
  it('reports a confirmed booking on a completed slot as played', () => {
    expect(on('COMPLETED', 'CONFIRMED')).toBe('PLAYED');
  });

  it('reports a booking still on the waiting list as not promoted', () => {
    expect(on('COMPLETED', 'WAITLISTED')).toBe('NOT_PROMOTED');
  });

  it('reports a withdrawal as a withdrawal', () => {
    expect(on('COMPLETED', 'WITHDRAWN')).toBe('WITHDREW');
  });

  it('reports an admin removal as a removal', () => {
    expect(on('COMPLETED', 'REMOVED')).toBe('REMOVED');
  });

  it('reports a confirmed booking on a cancelled slot as cancelled', () => {
    expect(on('CANCELLED', 'CONFIRMED')).toBe('SLOT_CANCELLED');
  });

  // The two overlaps precedence exists to settle. Someone who left before the
  // slot was cancelled did not have a session cancelled on them, and the record
  // must not credit them with one.
  it('prefers the withdrawal over a later cancellation of the slot', () => {
    expect(on('CANCELLED', 'WITHDRAWN')).toBe('WITHDREW');
  });

  it('prefers the removal over a later cancellation of the slot', () => {
    expect(on('CANCELLED', 'REMOVED')).toBe('REMOVED');
  });

  // UNDER_STRENGTH is not a neutral pre-tick state: the tick turns it into
  // CANCELLED when it closes the slot, so a past slot still bearing it is a
  // session that did not happen.
  it('reports a confirmed booking on a still-under-strength slot as cancelled', () => {
    expect(on('UNDER_STRENGTH', 'CONFIRMED')).toBe('SLOT_CANCELLED');
  });

  it('prefers the withdrawal over a slot still under strength', () => {
    expect(on('UNDER_STRENGTH', 'WITHDRAWN')).toBe('WITHDREW');
  });

  // The tick closes past slots on a schedule, so a slot that has just finished
  // is still OPEN or ALLOCATED. History must read the same either way, or it
  // goes blank for the minutes between the slot ending and the tick running.
  it('reads a not-yet-closed past slot from the booking status alone', () => {
    expect(on('ALLOCATED', 'CONFIRMED')).toBe('PLAYED');
    expect(on('OPEN', 'WAITLISTED')).toBe('NOT_PROMOTED');
  });
});
