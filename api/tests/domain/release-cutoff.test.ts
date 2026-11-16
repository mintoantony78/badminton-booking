import { describe, it, expect } from 'vitest';
import {
  applyBooking, applyRosterAction, applyWithdrawal, confirmedOf, reconcile,
} from '../../src/domain/booking.js';
import { capacityOf } from '../../src/domain/rules.js';
import type { BookingEntry, SlotDoc } from '../../src/domain/types.js';

/**
 * Spec section 5.3: "Releases can only happen at the cutoff, and are permanent."
 *
 * The permanence half is exercised by reconcile.test.ts. This suite covers the
 * other half: before the cutoff a re-allocation must still seat people sensibly
 * on the courts that are open, but must not shrink courtCount and must not tell
 * the admins to cancel anything with the venue.
 */

const BEFORE_CUTOFF = new Date('2026-09-07T10:00:00.000Z');
const AFTER_CUTOFF = new Date('2026-09-08T10:00:00.000Z');

/** Fifteen equally ranked players: the allocator's tie-break makes this deterministic. */
const FIFTEEN = Array.from({ length: 15 }, (_, i) => `q${i}`);
const rankOf = (): number => 50;

function booking(playerId: string, minute: number, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId,
    bookedAt: `2026-09-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
    status: 'CONFIRMED', court: null, pinned: false, withdrawnAt: null, removedBy: null,
    ...over,
  };
}

/** The spec's own worked-example slot: courtCount 3, maxPerCourt 5, minPerCourt 4. */
function threeCourts(ids: string[], over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 'slot_2026-09-08T1900_venue-a',
    venueId: 'venue-a', venueName: 'Venue A',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 3, maxPerCourt: 5, minPerCourt: 4,
    status: 'OPEN', allocatedAt: null, courtsReleased: 0,
    bookings: ids.map((id, i) => booking(id, i)),
    ...over,
  };
}

function withdraw(s: SlotDoc, playerId: string): SlotDoc {
  const result = applyWithdrawal(s, playerId, BEFORE_CUTOFF);
  if ('error' in result) throw new Error(result.error);
  return result.slot;
}

/** Fill the slot, allocate it, then withdraw four people — all before the cutoff. */
function thinnedBeforeCutoff(): SlotDoc {
  let s = reconcile(threeCourts(FIFTEEN), rankOf, BEFORE_CUTOFF).slot;
  for (const victim of FIFTEEN.slice(0, 4)) {
    s = reconcile(withdraw(s, victim), rankOf, BEFORE_CUTOFF).slot;
  }
  return s;
}

describe('C2 — withdrawals before the cutoff must not release a court', () => {
  it('keeps courtCount and signals no release at every step down to 11 confirmed', () => {
    let s = reconcile(threeCourts(FIFTEEN), rankOf, BEFORE_CUTOFF).slot;
    // Grouped across all three courts, but still OPEN: nothing finalises
    // before the cutoff, which is exactly why nothing may be released here.
    expect(s.status).toBe('OPEN');
    expect(s.bookings.filter((b) => b.court !== null)).toHaveLength(15);
    expect(s.courtCount).toBe(3);

    for (const victim of FIFTEEN.slice(0, 4)) {
      const result = reconcile(withdraw(s, victim), rankOf, BEFORE_CUTOFF);
      s = result.slot;
      expect(result.released).toBe(0);
      expect(s.courtCount).toBe(3);
      expect(s.courtsReleased).toBe(0);
    }

    expect(confirmedOf(s)).toHaveLength(11);
    expect(capacityOf(s)).toBe(15);
    expect(capacityOf(s)).toBeGreaterThan(confirmedOf(s).length);
  });

  it('still seats the thinned roster sensibly, with nobody on a one-player court', () => {
    const s = thinnedBeforeCutoff();
    const sizes = [1, 2, 3].map((court) => s.bookings.filter((b) => b.court === court).length);

    expect(sizes).toEqual([6, 5, 0]);
    expect(s.bookings.filter((b) => b.status === 'CONFIRMED' && b.court === null)).toEqual([]);
  });

  it('lets a newcomer book, be confirmed and be seated afterwards', () => {
    const booked = applyBooking(thinnedBeforeCutoff(), 'kip', BEFORE_CUTOFF);
    expect('error' in booked).toBe(false);
    if ('error' in booked) return;
    expect(booked.status).toBe('CONFIRMED');

    const after = reconcile(booked.slot, rankOf, BEFORE_CUTOFF).slot;
    const kip = after.bookings.find((b) => b.playerId === 'kip')!;
    expect(kip.status).toBe('CONFIRMED');
    expect(kip.court).not.toBeNull();
  });
});

describe('C2 — a move must be judged against the courts actually in use', () => {
  // courtCount now deliberately outlives the courts the allocator opens before
  // the cutoff (11 confirmed, minPerCourt 4 => 2 courts open of 3). A move to
  // court 3 used to be accepted and pinned, return 200, and then be silently
  // discarded by allocate(), which drops any pin naming a court above the number
  // it opened — so the admin was told an action succeeded that never happened,
  // and the player could be emailed a court change they did not get.
  it('refuses a move to a court that exists but is not open', () => {
    const s = thinnedBeforeCutoff();
    expect(s.courtCount).toBe(3);
    expect(new Set(s.bookings.filter((b) => b.court !== null).map((b) => b.court)).size).toBe(2);

    const target = confirmedOf(s)[0]!.playerId;
    const result = applyRosterAction(s, { kind: 'move', playerId: target, court: 3 }, BEFORE_CUTOFF);

    expect('error' in result).toBe(true);
    if ('error' in result) expect(result.error).toMatch(/2 (of|courts)/i);
  });

  it('still allows a move onto a court that is open', () => {
    const s = thinnedBeforeCutoff();
    const target = s.bookings.find((b) => b.status === 'CONFIRMED' && b.court === 1)!.playerId;

    const result = applyRosterAction(s, { kind: 'move', playerId: target, court: 2 }, BEFORE_CUTOFF);

    expect('slot' in result).toBe(true);
  });
});

describe('C2 — an admin re-allocation before the cutoff must not release a court', () => {
  it('leaves courtCount alone on an OPEN, half-full slot', () => {
    // { kind: 'reallocate' } sets forceAllocate. Five weeks out, on 7 of 15 seats,
    // it must lay people out rather than permanently destroy two of three courts.
    const s = threeCourts(FIFTEEN.slice(0, 7), { status: 'OPEN' });
    const result = reconcile(s, rankOf, BEFORE_CUTOFF, { forceAllocate: true });

    expect(result.released).toBe(0);
    expect(result.slot.courtCount).toBe(3);
    expect(result.slot.courtsReleased).toBe(0);
    expect(capacityOf(result.slot)).toBeGreaterThanOrEqual(confirmedOf(result.slot).length);
    expect(result.slot.bookings.filter((b) => b.court !== null)).toHaveLength(7);
  });
});

describe('C2 — the release the spec does want still happens', () => {
  it('releases two courts for the same roster once the cutoff has passed', () => {
    const s = threeCourts(FIFTEEN.slice(0, 7), { status: 'OPEN' });
    const result = reconcile(s, rankOf, AFTER_CUTOFF, { finalise: true });

    expect(result.released).toBe(2);
    expect(result.slot.courtCount).toBe(1);
    expect(result.slot.courtsReleased).toBe(2);
  });

  it('releases on the admin play-anyway decision, which is itself a cutoff decision', () => {
    const s = threeCourts(FIFTEEN.slice(0, 3), { status: 'UNDER_STRENGTH' });
    const result = reconcile(s, rankOf, BEFORE_CUTOFF, { ignoreMinimum: true, forceAllocate: true });

    expect(result.slot.status).toBe('ALLOCATED');
    expect(result.released).toBe(2);
    expect(result.slot.courtCount).toBe(1);
    expect(result.slot.courtsReleased).toBe(2);
  });
});

describe('a roster change after the cutoff is not the cutoff', () => {
  // The reported bug: a four-court slot created inside its last 24 hours lost
  // three courts the moment an admin added its fourth player, because every
  // reconcile after the cutoff counted as the cutoff's release decision.
  it('releases nothing when players are added to an unsettled slot after its cutoff', () => {
    let s = threeCourts([], { status: 'OPEN' });
    for (const id of FIFTEEN.slice(0, 7)) {
      s = reconcile({ ...s, bookings: [...s.bookings, booking(id, s.bookings.length)] }, rankOf, AFTER_CUTOFF).slot;
      expect(s.courtCount).toBe(3);
      expect(s.courtsReleased).toBe(0);
    }
    // Still provisional, so the cutoff job finds it and settles it once.
    expect(s.status).toBe('OPEN');
    expect(capacityOf(s)).toBe(15);
  });

  it('allocates an UNDER_STRENGTH slot an admin fills, without releasing its courts', () => {
    const s = threeCourts(FIFTEEN.slice(0, 7), { status: 'UNDER_STRENGTH' });
    const result = reconcile(s, rankOf, AFTER_CUTOFF);

    expect(result.slot.status).toBe('ALLOCATED');
    expect(result.slot.allocatedAt).toBe(AFTER_CUTOFF.toISOString());
    expect(result.released).toBe(0);
    expect(result.slot.courtCount).toBe(3);
  });

  it('releases only when the cutoff job settles the slot, and only once', () => {
    const settled = reconcile(threeCourts(FIFTEEN.slice(0, 7), { status: 'OPEN' }), rankOf, AFTER_CUTOFF, { finalise: true }).slot;
    expect(settled.courtCount).toBe(1);
    const again = reconcile(settled, rankOf, AFTER_CUTOFF);
    expect(again.released).toBe(0);
    expect(again.slot.courtCount).toBe(1);
  });
});
