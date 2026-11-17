import { describe, it, expect } from 'vitest';
import {
  DEFAULT_BOOKING_RULES, memberHorizon, releaseOnOrBefore, slotOpensAt, validateBookingRules, type BookingRules,
} from '../../src/domain/bookingRules.js';
import { cutoffAt, isAfterCutoff, opensAt, opensOnLabel } from '../../src/domain/rules.js';
import { weekOpensAt } from '../../src/domain/week.js';
import { applyBooking, applyWithdrawal } from '../../src/domain/booking.js';
import type { SlotDoc } from '../../src/domain/types.js';

const SUNDAY_9AM_14_DAYS: BookingRules = { releaseWeekday: 0, releaseTime: '09:00', windowDays: 14, closeHours: 6 };

function slot(startsAt: string, over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 's1', venueId: 'v', venueName: 'Hall', startsAt,
    endsAt: new Date(Date.parse(startsAt) + 7_200_000).toISOString(),
    courtCount: 1, maxPerCourt: 5, minPerCourt: 4, status: 'OPEN',
    allocatedAt: null, courtsReleased: 0, bookings: [], free: false, ...over,
  };
}

describe('the default booking rules', () => {
  it('open every slot exactly when the old fixed rule did, across clock changes', () => {
    // Every three hours for two years: Friday-00:00 releases of 8 days must
    // reproduce "a Saturday–Friday week opens at midnight the Friday before".
    for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2028, 0, 1); t += 3 * 3_600_000) {
      const at = new Date(t);
      expect(slotOpensAt(at, DEFAULT_BOOKING_RULES).toISOString(), at.toISOString()).toBe(weekOpensAt(at).toISOString());
    }
  });

  it('close 24 hours before the start, as before', () => {
    expect(cutoffAt(slot('2026-11-20T19:00:00.000Z'))).toBe('2026-11-19T19:00:00.000Z');
  });
});

describe('a custom weekly release: Sundays at 09:00, 14 days ahead, closing 6 hours before', () => {
  const r = SUNDAY_9AM_14_DAYS;

  it('finds the release on or before a moment, at the London time', () => {
    expect(releaseOnOrBefore(new Date('2026-11-22T08:59:00Z'), r).at.toISOString()).toBe('2026-11-15T09:00:00.000Z');
    expect(releaseOnOrBefore(new Date('2026-11-22T09:00:00Z'), r).at.toISOString()).toBe('2026-11-22T09:00:00.000Z');
    // In summer 09:00 London is 08:00 UTC.
    expect(releaseOnOrBefore(new Date('2026-07-15T12:00:00Z'), r).at.toISOString()).toBe('2026-07-12T08:00:00.000Z');
  });

  it('opens each slot in the first release whose 14 days reach it', () => {
    expect(opensAt(slot('2026-11-30T18:00:00.000Z'), r)).toBe('2026-11-22T09:00:00.000Z');
    expect(opensAt(slot('2026-12-06T08:00:00.000Z'), r)).toBe('2026-11-22T09:00:00.000Z');
    // Just past that window's end (Sun 6 Dec 09:00): the following release.
    expect(opensAt(slot('2026-12-06T10:00:00.000Z'), r)).toBe('2026-11-29T09:00:00.000Z');
  });

  it('says when booking opens, with the time when it is not midnight', () => {
    expect(opensOnLabel(slot('2026-12-06T10:00:00.000Z'), r)).toBe('Sun 29 Nov, 09:00');
  });

  it('lets members see to the end of the next release\'s window', () => {
    // Wed 25 Nov: the next release is Sun 29 Nov, whose 14 days end Sun 13 Dec at 09:00.
    expect(memberHorizon(new Date('2026-11-25T12:00:00Z'), r).toISOString()).toBe('2026-12-13T09:00:00.000Z');
  });

  it('closes booking and withdrawing 6 hours before the start', () => {
    const s = slot('2026-11-25T19:00:00.000Z');
    expect(cutoffAt(s, r)).toBe('2026-11-25T13:00:00.000Z');
    expect(isAfterCutoff(s, new Date('2026-11-25T12:59:00Z'), r)).toBe(false);
    expect(isAfterCutoff(s, new Date('2026-11-25T13:00:00Z'), r)).toBe(true);
  });

  it('is what a member booking and withdrawing is held to', () => {
    const s = slot('2026-12-06T10:00:00.000Z');
    expect(applyBooking(s, 'p1', new Date('2026-11-28T12:00:00Z'), { rules: r }))
      .toEqual({ error: 'booking for this slot opens on Sun 29 Nov, 09:00' });
    expect(applyBooking(s, 'p1', new Date('2026-11-29T09:00:00Z'), { rules: r })).toMatchObject({ status: 'CONFIRMED' });
    expect(applyBooking(s, 'p1', new Date('2026-12-06T04:00:00Z'), { rules: r }))
      .toEqual({ error: 'bookings closed 6 hours before the start time' });
    // An admin is held to neither end.
    expect(applyBooking(s, 'p1', new Date('2026-11-28T12:00:00Z'), { rules: r, byAdmin: true })).toMatchObject({ status: 'CONFIRMED' });

    const booked = applyBooking(s, 'p1', new Date('2026-12-01T12:00:00Z'), { rules: r });
    if (!('slot' in booked)) throw new Error('expected a booking');
    expect(applyWithdrawal(booked.slot, 'p1', new Date('2026-12-06T04:30:00Z'), r))
      .toEqual({ error: 'withdrawals close 6 hours before the start time' });
  });
});

describe('validateBookingRules', () => {
  it('accepts a sensible set, filling what is missing from the current rules', () => {
    expect(validateBookingRules({ releaseWeekday: 0, releaseTime: '09:00' })).toEqual({
      rules: { ...DEFAULT_BOOKING_RULES, releaseWeekday: 0, releaseTime: '09:00' },
    });
  });

  it('refuses what would break the booking window, and says why', () => {
    expect(validateBookingRules({ releaseWeekday: 7 })).toMatchObject({ error: expect.stringContaining('day of the week') });
    expect(validateBookingRules({ releaseTime: '9am' })).toMatchObject({ error: expect.stringContaining('24-hour time') });
    expect(validateBookingRules({ windowDays: 5 })).toMatchObject({ error: expect.stringContaining('never bookable') });
    expect(validateBookingRules({ closeHours: -1 })).toMatchObject({ error: expect.stringContaining('between 0 and') });
    expect(validateBookingRules({ windowDays: 7, closeHours: 168 })).toMatchObject({ error: expect.stringContaining('close before it opens') });
    expect(validateBookingRules({ windowDays: '14' })).toMatchObject({ error: expect.stringContaining('days ahead') });
  });
});
