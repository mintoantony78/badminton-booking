import { describe, it, expect } from 'vitest';
import { sessionCharges, statement, summaries, totalsFor } from '../../src/domain/billing.js';
import type { AccountLine, BookingEntry, RatePeriod, SlotDoc } from '../../src/domain/types.js';

const NOW = new Date('2026-11-01T12:00:00.000Z');
const AUTUMN: RatePeriod = { id: 'rate_a', from: '2026-09-01', to: '2026-10-24', pencePerHour: 500, note: '' };
const WINTER: RatePeriod = { id: 'rate_w', from: '2026-10-25', to: null, pencePerHour: 700, note: '' };

function booking(playerId: string, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId, bookedAt: '2026-08-01T10:00:00.000Z', status: 'CONFIRMED',
    court: 1, pinned: false, withdrawnAt: null, removedBy: null, ...over,
  };
}

function slot(id: string, startsAt: string, endsAt: string, bookings: BookingEntry[], over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id, venueId: 'v', venueName: 'Hall', startsAt, endsAt,
    courtCount: 1, maxPerCourt: 5, minPerCourt: 4,
    status: 'COMPLETED', allocatedAt: null, courtsReleased: 0, bookings, ...over,
  };
}

function line(over: Partial<AccountLine>): AccountLine {
  return {
    id: 'line_1', playerId: 'bo', kind: 'ITEM', date: '2026-09-10', amountPence: 1500,
    label: 'T-shirt', method: null, note: '', batchId: null,
    createdBy: 'admin', createdAt: '2026-09-10T10:00:00.000Z', updatedBy: null, updatedAt: null, ...over,
  };
}

const TWO_HOURS_SEPT_10 = ['2026-09-10T17:00:00.000Z', '2026-09-10T19:00:00.000Z'] as const;

describe('sessionCharges', () => {
  it('charges only players who Played a finished slot', () => {
    const s = slot('s1', ...TWO_HOURS_SEPT_10, [
      booking('bo'),
      booking('cy', { status: 'WITHDRAWN', withdrawnAt: '2026-09-09T10:00:00.000Z' }),
      booking('di', { status: 'REMOVED', removedBy: 'admin' }),
      booking('ed', { status: 'WAITLISTED', court: null }),
    ]);
    expect(sessionCharges([s], [AUTUMN], NOW).map((c) => c.playerId)).toEqual(['bo']);
  });

  it('charges nothing for a cancelled slot or one that has not finished', () => {
    const cancelled = slot('s1', ...TWO_HOURS_SEPT_10, [booking('bo')], { status: 'CANCELLED' });
    const upcoming = slot('s2', '2026-11-01T17:00:00.000Z', '2026-11-01T19:00:00.000Z', [booking('bo')], { status: 'OPEN' });
    expect(sessionCharges([cancelled, upcoming], [AUTUMN, WINTER], NOW)).toEqual([]);
  });

  it('prices the slot length at the rate in force that day', () => {
    const s = slot('s1', '2026-09-10T17:00:00.000Z', '2026-09-10T18:30:00.000Z', [booking('bo')]);
    expect(sessionCharges([s], [AUTUMN], NOW)).toEqual([{
      playerId: 'bo', slotId: 's1', date: '2026-09-10', startsAt: '2026-09-10T17:00:00.000Z',
      venueName: 'Hall', hours: 1.5, pricing: 'RATE', pencePerHour: 500, amountPence: 750,
    }]);
  });

  it('finds the rate by London date, in the first hour of a period on the clock-change weekend', () => {
    // 00:30 BST on Sunday 25 October is 23:30 UTC on the 24th: the London date
    // is the 25th, which is WINTER's first day.
    const s = slot('s1', '2026-10-24T23:30:00.000Z', '2026-10-25T01:30:00.000Z', [booking('bo')]);
    expect(sessionCharges([s], [AUTUMN, WINTER], NOW)[0]).toMatchObject({
      date: '2026-10-25', pencePerHour: 700, amountPence: 1400,
    });
  });

  it('flags a session no period covers, and charges it nothing', () => {
    const s = slot('s1', '2026-10-30T17:00:00.000Z', '2026-10-30T19:00:00.000Z', [booking('bo')]);
    expect(sessionCharges([s], [AUTUMN], NOW)[0]).toMatchObject({
      pricing: 'NO_RATE', pencePerHour: null, amountPence: 0, hours: 2,
    });
  });

  it('charges a free session nothing, and still counts its hours', () => {
    const s = slot('s1', ...TWO_HOURS_SEPT_10, [booking('bo')], { free: true });
    expect(sessionCharges([s], [AUTUMN], NOW)[0]).toMatchObject({
      pricing: 'FREE', pencePerHour: null, amountPence: 0, hours: 2,
    });
  });

  it('rounds each session to the nearest penny', () => {
    // 100 minutes at £5/hour is 833.33p.
    const s = slot('s1', '2026-09-10T17:00:00.000Z', '2026-09-10T18:40:00.000Z', [booking('bo')]);
    expect(sessionCharges([s], [AUTUMN], NOW)[0]?.amountPence).toBe(833);
  });

  it('rounds half up exactly, not by floating-point hours (65 min at 54p/h is 59p)', () => {
    const LOW_RATE: RatePeriod = { id: 'rate_low', from: '2026-09-01', to: '2026-10-24', pencePerHour: 54, note: '' };
    const s = slot('s1', '2026-09-10T17:00:00.000Z', '2026-09-10T18:05:00.000Z', [booking('bo')]);
    expect(sessionCharges([s], [LOW_RATE], NOW)[0]?.amountPence).toBe(59);
  });

  it('reads nothing before the billing start, and nothing at all with no periods', () => {
    const early = slot('s1', '2026-08-20T17:00:00.000Z', '2026-08-20T19:00:00.000Z', [booking('bo')]);
    expect(sessionCharges([early], [AUTUMN], NOW)).toEqual([]);
    expect(sessionCharges([slot('s2', ...TWO_HOURS_SEPT_10, [booking('bo')])], [], NOW)).toEqual([]);
  });
});

describe('totalsFor and summaries', () => {
  const charged = slot('s1', ...TWO_HOURS_SEPT_10, [booking('bo')]);
  const unpriced = slot('s2', '2026-10-30T17:00:00.000Z', '2026-10-30T19:00:00.000Z', [booking('bo')]);
  const charges = sessionCharges([charged, unpriced], [AUTUMN], NOW);
  const lines = [
    // Dated before the billing start, and still counted: lines are never bounded.
    line({ id: 'l1', date: '2026-01-05', amountPence: 1500 }),
    line({ id: 'l2', amountPence: -500, label: 'Discount' }),
    line({ id: 'l3', kind: 'PAYMENT', amountPence: 1200, label: null, method: 'CASH' }),
  ];

  it('adds sessions and items, and takes payments off', () => {
    expect(totalsFor(charges, lines)).toEqual({
      hours: 4, sessionPence: 1000, itemPence: 1000, paymentPence: 1200,
      balancePence: 800, noRateSessions: 1,
    });
  });

  it('gives every player a row, zeros included', () => {
    expect(summaries(['bo', 'cy'], charges, lines)).toEqual([
      { playerId: 'bo', hours: 4, sessionPence: 1000, itemPence: 1000, paymentPence: 1200, balancePence: 800, noRateSessions: 1 },
      { playerId: 'cy', hours: 0, sessionPence: 0, itemPence: 0, paymentPence: 0, balancePence: 0, noRateSessions: 0 },
    ]);
  });
});

describe('statement', () => {
  const charges = sessionCharges([
    slot('s1', ...TWO_HOURS_SEPT_10, [booking('bo')]),
    slot('s2', '2026-09-20T17:00:00.000Z', '2026-09-20T19:00:00.000Z', [booking('bo')]),
  ], [AUTUMN], NOW);
  const lines = [
    line({ id: 'pay', kind: 'PAYMENT', label: null, method: 'CARD', amountPence: 1000, createdAt: '2026-09-10T20:00:00.000Z' }),
    line({ id: 'early', createdAt: '2026-09-10T08:00:00.000Z' }),
    line({ id: 'late', createdAt: '2026-09-10T09:00:00.000Z' }),
    line({ id: 'kit', date: '2026-09-25', amountPence: 2000, label: 'Kit' }),
  ];

  it('orders newest date first; on one date sessions, then items (latest first), then payments', () => {
    const order = statement(charges, lines, null).lines
      .map((l) => (l.type === 'SESSION' ? `session ${l.slotId}` : l.id));
    expect(order).toEqual(['kit', 'session s2', 'session s1', 'late', 'early', 'pay']);
  });

  it('narrows lines and subtotals to a range, and keeps the totals whole', () => {
    const result = statement(charges, lines, { from: '2026-09-15', to: '2026-09-30' });
    expect(result.lines.map((l) => (l.type === 'SESSION' ? l.slotId : l.id))).toEqual(['kit', 's2']);
    expect(result.range).toEqual({
      from: '2026-09-15', to: '2026-09-30', hours: 2, sessionPence: 1000, itemPence: 2000, paymentPence: 0,
    });
    expect(result.totals.balancePence).toBe(2000 + 3000 + 2000 - 1000);
  });

  it('shapes an item and a payment line without their account-only fields', () => {
    const [kit] = statement([], [lines[3]!], null).lines;
    expect(kit).toEqual({
      type: 'ITEM', id: 'kit', date: '2026-09-25', label: 'Kit', amountPence: 2000, note: '',
      createdBy: 'admin', createdAt: '2026-09-10T10:00:00.000Z', updatedBy: null, updatedAt: null,
    });
    const [pay] = statement([], [lines[0]!], null).lines;
    expect(pay).toMatchObject({ type: 'PAYMENT', id: 'pay', method: 'CARD', amountPence: 1000 });
    expect(pay).not.toHaveProperty('label');
  });
});
