import { describe, it, expect } from 'vitest';
import {
  applyBooking, applyWithdrawal, applyRemoval,
  confirmedOf, waitlistOf, waitlistPosition,
} from '../../src/domain/booking.js';
import type { BookingEntry, SlotDoc } from '../../src/domain/types.js';

const BEFORE_CUTOFF = new Date('2026-09-07T10:00:00.000Z');
const AFTER_CUTOFF = new Date('2026-09-08T10:00:00.000Z');

function booking(playerId: string, minute: number, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId,
    bookedAt: `2026-09-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
    status: 'CONFIRMED',
    court: null,
    pinned: false,
    withdrawnAt: null,
    removedBy: null,
    ...over,
  };
}

function slot(bookings: BookingEntry[] = [], over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 'slot_2026-09-08T1900_venue-a',
    venueId: 'venue-a',
    venueName: 'Venue A',
    startsAt: '2026-09-08T18:00:00.000Z',
    endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 2,
    maxPerCourt: 5,
    minPerCourt: 4,
    status: 'OPEN',
    allocatedAt: null,
    courtsReleased: 0,
    bookings,
    ...over,
  };
}

describe('confirmedOf / waitlistOf / waitlistPosition', () => {
  const s = slot([
    booking('a', 1),
    booking('b', 2, { status: 'WAITLISTED' }),
    booking('c', 3, { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T10:00:00.000Z' }),
    booking('d', 4, { status: 'WAITLISTED' }),
    booking('e', 5, { status: 'REMOVED', removedBy: 'admin' }),
  ]);

  it('counts only confirmed bookings', () => {
    expect(confirmedOf(s).map((b) => b.playerId)).toEqual(['a']);
  });

  it('orders the waiting list by booking time', () => {
    expect(waitlistOf(s).map((b) => b.playerId)).toEqual(['b', 'd']);
  });

  it('reports 1-based waitlist positions', () => {
    expect(waitlistPosition(s, 'b')).toBe(1);
    expect(waitlistPosition(s, 'd')).toBe(2);
  });

  it('returns null for someone not on the waiting list', () => {
    expect(waitlistPosition(s, 'a')).toBeNull();
    expect(waitlistPosition(s, 'nobody')).toBeNull();
  });
});

describe('applyBooking', () => {
  it('confirms while below capacity', () => {
    const result = applyBooking(slot(), 'a', BEFORE_CUTOFF);
    expect(result).toMatchObject({ status: 'CONFIRMED' });
    expect('slot' in result && result.slot.bookings).toHaveLength(1);
  });

  it('waitlists once capacity is reached', () => {
    const full = slot(Array.from({ length: 10 }, (_, i) => booking(`c${i}`, i)));
    const result = applyBooking(full, 'late', BEFORE_CUTOFF);
    expect(result).toMatchObject({ status: 'WAITLISTED' });
  });

  it('does not count withdrawn bookings toward capacity', () => {
    const bookings = Array.from({ length: 10 }, (_, i) => booking(`c${i}`, i));
    bookings[0] = booking('c0', 0, { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T10:00:00.000Z' });
    const result = applyBooking(slot(bookings), 'late', BEFORE_CUTOFF);
    expect(result).toMatchObject({ status: 'CONFIRMED' });
  });

  it('refuses a second live booking by the same player', () => {
    const result = applyBooking(slot([booking('a', 1)]), 'a', BEFORE_CUTOFF);
    expect(result).toEqual({ error: 'already booked on this slot' });
  });

  it('lets a withdrawn player re-book with a fresh timestamp at the back', () => {
    const withdrawn = slot([
      booking('a', 1, { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T10:00:00.000Z' }),
    ]);
    const result = applyBooking(withdrawn, 'a', BEFORE_CUTOFF);
    expect(result).toMatchObject({ status: 'CONFIRMED' });
    if ('slot' in result) {
      expect(result.slot.bookings).toHaveLength(2);
      expect(result.slot.bookings[1]!.bookedAt).toBe(BEFORE_CUTOFF.toISOString());
    }
  });

  it('refuses a booking after the cutoff', () => {
    expect(applyBooking(slot(), 'a', AFTER_CUTOFF))
      .toEqual({ error: 'bookings closed 24 hours before the start time' });
  });

  // The other end of the window. The fixture slot is Tuesday 8 September, in
  // the week that begins Saturday the 5th; that week opens a day before it
  // does, at midnight London on Friday the 4th — 23:00 UTC on the 3rd in BST.
  it('refuses a booking before its week opens, and says which day it opens', () => {
    expect(applyBooking(slot(), 'a', new Date('2026-09-03T22:59:59.999Z')))
      .toEqual({ error: 'booking for this slot opens on Fri 4 Sept' });
  });

  it('takes a booking at the very instant the week opens', () => {
    expect(applyBooking(slot(), 'a', new Date('2026-09-03T23:00:00.000Z')))
      .toMatchObject({ status: 'CONFIRMED' });
  });

  it('reports the closed window before the "already booked" clash', () => {
    // Order matters where both apply: "you already hold a booking" would be a
    // confusing answer to someone who could not have made one yet.
    const booked = slot([booking('a', 1)]);
    expect(applyBooking(booked, 'a', new Date('2026-09-01T10:00:00.000Z')))
      .toEqual({ error: 'booking for this slot opens on Fri 4 Sept' });
  });

  it('refuses a booking on a cancelled slot', () => {
    expect(applyBooking(slot([], { status: 'CANCELLED' }), 'a', BEFORE_CUTOFF))
      .toEqual({ error: 'this slot has been cancelled' });
  });

  it('does not mutate the slot it was given', () => {
    const original = slot();
    applyBooking(original, 'a', BEFORE_CUTOFF);
    expect(original.bookings).toHaveLength(0);
  });
});

describe('applyWithdrawal', () => {
  it('marks the booking withdrawn and stamps the time', () => {
    const result = applyWithdrawal(slot([booking('a', 1)]), 'a', BEFORE_CUTOFF);
    expect('slot' in result).toBe(true);
    if ('slot' in result) {
      expect(result.slot.bookings[0]!.status).toBe('WITHDRAWN');
      expect(result.slot.bookings[0]!.withdrawnAt).toBe(BEFORE_CUTOFF.toISOString());
      expect(result.slot.bookings[0]!.court).toBeNull();
    }
  });

  it('clears any pin so the freed seat does not hold a phantom placement', () => {
    const pinned = slot([booking('a', 1, { pinned: true, court: 2 })]);
    const result = applyWithdrawal(pinned, 'a', BEFORE_CUTOFF);
    if ('slot' in result) expect(result.slot.bookings[0]!.pinned).toBe(false);
  });

  it('refuses after the cutoff', () => {
    expect(applyWithdrawal(slot([booking('a', 1)]), 'a', AFTER_CUTOFF))
      .toEqual({ error: 'withdrawals close 24 hours before the start time' });
  });

  it('refuses when the player has no live booking', () => {
    expect(applyWithdrawal(slot(), 'a', BEFORE_CUTOFF))
      .toEqual({ error: 'no booking to withdraw' });
  });

  it('works for a waitlisted player too', () => {
    const result = applyWithdrawal(slot([booking('a', 1, { status: 'WAITLISTED' })]), 'a', BEFORE_CUTOFF);
    expect('slot' in result).toBe(true);
  });
});

describe('applyRemoval', () => {
  it('marks the booking removed and records who did it, even after the cutoff', () => {
    const result = applyRemoval(slot([booking('a', 1)]), 'a', 'admin-1', AFTER_CUTOFF);
    expect('slot' in result).toBe(true);
    if ('slot' in result) {
      expect(result.slot.bookings[0]!.status).toBe('REMOVED');
      expect(result.slot.bookings[0]!.removedBy).toBe('admin-1');
    }
  });

  it('refuses when the player has no live booking', () => {
    expect(applyRemoval(slot(), 'a', 'admin-1', AFTER_CUTOFF))
      .toEqual({ error: 'no booking to remove' });
  });
});

// Spec section 6.1: "The admin can always act, including after the cutoff."
// The booking window governs members booking themselves; an admin placing
// someone skips both ends of it, and every other rule still holds.
describe('applyBooking — added by an admin', () => {
  it('adds a player after the cutoff', () => {
    expect(applyBooking(slot(), 'a', AFTER_CUTOFF, { byAdmin: true }))
      .toMatchObject({ status: 'CONFIRMED' });
  });

  it('adds a player before the week opens', () => {
    expect(applyBooking(slot(), 'a', new Date('2026-09-01T10:00:00.000Z'), { byAdmin: true }))
      .toMatchObject({ status: 'CONFIRMED' });
  });

  it('puts the player on the waiting list when the slot is full', () => {
    const full = slot(Array.from({ length: 10 }, (_, i) => booking(`c${i}`, i)));
    expect(applyBooking(full, 'late', AFTER_CUTOFF, { byAdmin: true }))
      .toMatchObject({ status: 'WAITLISTED' });
  });

  it('still refuses a cancelled slot', () => {
    expect(applyBooking(slot([], { status: 'CANCELLED' }), 'a', AFTER_CUTOFF, { byAdmin: true }))
      .toEqual({ error: 'this slot has been cancelled' });
  });

  it('still refuses a player who already holds a live booking', () => {
    expect(applyBooking(slot([booking('a', 1)]), 'a', AFTER_CUTOFF, { byAdmin: true }))
      .toEqual({ error: 'already booked on this slot' });
  });
});
