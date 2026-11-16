import { describe, it, expect } from 'vitest';
import {
  applyBooking, applyWithdrawal, applyRosterAction, reconcile, confirmedOf,
} from '../../src/domain/booking.js';
import { capacityOf } from '../../src/domain/rules.js';
import type { BookingEntry, SlotDoc } from '../../src/domain/types.js';

/**
 * Regression suite for the seam between spec section 4.5 (WITHDRAWN/REMOVED entries are
 * retained for audit) and section 6.1 (a withdrawn player may re-book with a fresh
 * bookedAt). Together they mean a slot legitimately holds more than one entry for
 * the same playerId — one dead, one live — and every write path must address the
 * live entry, never the id.
 */

const BEFORE_CUTOFF = new Date('2026-09-07T10:00:00.000Z');

const RANKS: Record<string, number> = {
  bob: 10, cara: 11, dan: 12, alice: 13, eve: 90,
  f: 20, g: 21, h: 22, i: 23, j: 24, k: 25,
};
const rankOf = (id: string): number => RANKS[id] ?? 100;

function slot(bookings: BookingEntry[], over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 'slot_2026-09-08T1900_venue-a',
    venueId: 'venue-a', venueName: 'Venue A',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 1, maxPerCourt: 4, minPerCourt: 4,
    status: 'OPEN', allocatedAt: null, courtsReleased: 0,
    bookings,
    ...over,
  };
}

function unwrap(result: { slot: SlotDoc } | { error: string }): SlotDoc {
  if ('error' in result) throw new Error(`unexpected transition error: ${result.error}`);
  return result.slot;
}

/**
 * Every booking here happens on Sunday 6 September, inside the slot's window:
 * the slot is on Tuesday the 8th, in the week beginning Saturday the 5th, which
 * opened at midnight on Friday the 4th and closes 24 hours before the start.
 */
function book(s: SlotDoc, playerId: string, minute: number): SlotDoc {
  const at = new Date(`2026-09-06T10:${String(minute).padStart(2, '0')}:00.000Z`);
  const result = applyBooking(s, playerId, at);
  if ('error' in result) throw new Error(`unexpected booking error: ${result.error}`);
  return result.slot;
}

/**
 * The exact history from the review's executed reproduction: a full 1x4 slot, one
 * waiting player, and one player who withdrew and then re-booked.
 *
 * bookings: [alice#1 WITHDRAWN, bob, cara, dan, eve WAITLISTED, alice#2 CONFIRMED]
 */
function withdrawnThenReBooked(): SlotDoc {
  let s = slot([]);
  s = book(s, 'alice', 1);
  s = book(s, 'bob', 2);
  s = book(s, 'cara', 3);
  s = book(s, 'dan', 4);
  s = book(s, 'eve', 5);
  s = unwrap(applyWithdrawal(s, 'alice', new Date('2026-09-06T10:06:00.000Z')));
  s = book(s, 'alice', 7);
  return s;
}

const DEAD_INDEX = 0;

function deadEntry(s: SlotDoc): BookingEntry {
  return s.bookings[DEAD_INDEX]!;
}

function liveEntry(s: SlotDoc, playerId: string): BookingEntry {
  const live = s.bookings.filter(
    (b) => b.playerId === playerId && (b.status === 'CONFIRMED' || b.status === 'WAITLISTED'),
  );
  expect(live).toHaveLength(1);
  return live[0]!;
}

describe('withdraw then re-book — the fixture itself', () => {
  it('leaves one dead entry and one live entry for the same player', () => {
    const s = withdrawnThenReBooked();
    expect(s.bookings.map((b) => [b.playerId, b.status])).toEqual([
      ['alice', 'WITHDRAWN'],
      ['bob', 'CONFIRMED'],
      ['cara', 'CONFIRMED'],
      ['dan', 'CONFIRMED'],
      ['eve', 'WAITLISTED'],
      ['alice', 'CONFIRMED'],
    ]);
    expect(confirmedOf(s)).toHaveLength(capacityOf(s));
  });
});

describe('C1 — admin demote must not resurrect a withdrawn entry', () => {
  it('leaves the WITHDRAWN entry exactly as it was', () => {
    const demoted = unwrap(applyRosterAction(withdrawnThenReBooked(), {
      kind: 'demote', playerId: 'alice',
    }, BEFORE_CUTOFF));

    const dead = deadEntry(demoted);
    expect(dead.status).toBe('WITHDRAWN');
    expect(dead.withdrawnAt).toBe('2026-09-06T10:06:00.000Z');
    expect(dead.court).toBeNull();
    expect(dead.pinned).toBe(false);

    expect(liveEntry(demoted, 'alice').status).toBe('WAITLISTED');
  });

  it('never pushes the confirmed count past capacity when reconcile then promotes', () => {
    const demoted = unwrap(applyRosterAction(withdrawnThenReBooked(), {
      kind: 'demote', playerId: 'alice',
    }, BEFORE_CUTOFF));
    const result = reconcile(demoted, rankOf, BEFORE_CUTOFF);

    // An admin's demotion sticks, so the seat Alice left goes to Eve, the one
    // genuinely waiting player. Alice then holds no confirmed entry at all —
    // neither her live entry nor the retained WITHDRAWN one.
    expect(result.promoted).toEqual(['eve']);
    expect(confirmedOf(result.slot).length).toBeLessThanOrEqual(capacityOf(result.slot));
    expect(confirmedOf(result.slot).length).toBe(4);
    expect(
      result.slot.bookings.filter((b) => b.playerId === 'alice' && b.status === 'CONFIRMED'),
    ).toHaveLength(0);
    expect(liveEntry(result.slot, 'alice').status).toBe('WAITLISTED');
    expect(deadEntry(result.slot).status).toBe('WITHDRAWN');
    expect(deadEntry(result.slot).court).toBeNull();
  });

  it('gives the freed seat to the genuinely waitlisted player, and keeps the demoted one waiting', () => {
    const demoted = unwrap(applyRosterAction(withdrawnThenReBooked(), {
      kind: 'demote', playerId: 'alice',
    }, BEFORE_CUTOFF));
    const first = reconcile(demoted, rankOf, BEFORE_CUTOFF);
    expect(first.promoted).toEqual(['eve']);
    expect(liveEntry(first.slot, 'eve').status).toBe('CONFIRMED');

    // Another seat frees. Alice is now the only one waiting, but an admin put
    // her there, so the seat stays open rather than going back to her.
    const s = unwrap(applyWithdrawal(first.slot, 'bob', BEFORE_CUTOFF));
    const result = reconcile(s, rankOf, BEFORE_CUTOFF);

    expect(result.promoted).toEqual([]);
    expect(liveEntry(result.slot, 'alice').status).toBe('WAITLISTED');
  });
});

describe('C1 — reconcile fills one seat per promoted player', () => {
  it('confirms only one entry for a player a buggy write already duplicated', () => {
    // Not reachable from the fixed transitions, but stored documents written by the
    // earlier id-keyed patch do carry a resurrected entry like this one. Reconcile
    // must seat such a player once, not twice, or the slot silently exceeds capacity.
    const corrupt = slot([
      { ...deadEntry(withdrawnThenReBooked()), status: 'WAITLISTED' },
      ...withdrawnThenReBooked().bookings.slice(1),
    ]);
    const demoted = unwrap(applyRosterAction(corrupt, { kind: 'demote', playerId: 'alice' }, BEFORE_CUTOFF));
    const result = reconcile(demoted, rankOf, BEFORE_CUTOFF);

    expect(result.promoted).toEqual(['alice']);
    expect(
      result.slot.bookings.filter((b) => b.playerId === 'alice' && b.status === 'CONFIRMED'),
    ).toHaveLength(1);
    expect(confirmedOf(result.slot).length).toBeLessThanOrEqual(capacityOf(result.slot));
  });
});

describe('C1 — admin promote must not resurrect a withdrawn entry', () => {
  it('confirms only the live waitlisted entry', () => {
    const demoted = unwrap(applyRosterAction(withdrawnThenReBooked(), {
      kind: 'demote', playerId: 'alice',
    }, BEFORE_CUTOFF));
    const promoted = unwrap(applyRosterAction(demoted, {
      kind: 'promote', playerId: 'alice', court: 1,
    }, BEFORE_CUTOFF));

    const dead = deadEntry(promoted);
    expect(dead.status).toBe('WITHDRAWN');
    expect(dead.withdrawnAt).toBe('2026-09-06T10:06:00.000Z');
    expect(dead.court).toBeNull();
    expect(dead.pinned).toBe(false);

    const live = liveEntry(promoted, 'alice');
    expect(live.status).toBe('CONFIRMED');
    expect(live.court).toBe(1);
    expect(live.pinned).toBe(true);
    expect(confirmedOf(promoted).length).toBeLessThanOrEqual(capacityOf(promoted));
  });
});

describe('C1 — admin move and swap must not write onto a withdrawn entry', () => {
  /** The same withdraw/re-book history, on a 2-court slot with room to move. */
  function twoCourtHistory(): SlotDoc {
    let s = slot([], { courtCount: 2, maxPerCourt: 5, minPerCourt: 4 });
    s = book(s, 'alice', 1);
    s = unwrap(applyWithdrawal(s, 'alice', new Date('2026-09-06T10:06:00.000Z')));
    for (const [index, id] of ['bob', 'cara', 'dan', 'f', 'g', 'h', 'i'].entries()) {
      s = book(s, id, 10 + index);
    }
    s = book(s, 'alice', 20);
    return reconcile(s, rankOf, BEFORE_CUTOFF, { forceAllocate: true }).slot;
  }

  it('move writes court and pinned onto the live entry only', () => {
    const s = twoCourtHistory();
    const before = liveEntry(s, 'alice').court!;
    const target = before === 1 ? 2 : 1;

    const moved = unwrap(applyRosterAction(s, { kind: 'move', playerId: 'alice', court: target }, BEFORE_CUTOFF));

    const dead = deadEntry(moved);
    expect(dead.status).toBe('WITHDRAWN');
    expect(dead.court).toBeNull();
    expect(dead.pinned).toBe(false);

    expect(liveEntry(moved, 'alice').court).toBe(target);
    expect(liveEntry(moved, 'alice').pinned).toBe(true);
  });

  it('swap exchanges the two live entries and leaves the dead one alone', () => {
    const s = twoCourtHistory();
    const aliceCourt = liveEntry(s, 'alice').court;
    const partner = s.bookings.find(
      (b) => b.status === 'CONFIRMED' && b.court !== aliceCourt,
    )!.playerId;
    const partnerCourt = liveEntry(s, partner).court;

    const swapped = unwrap(applyRosterAction(s, {
      kind: 'swap', playerA: 'alice', playerB: partner,
    }, BEFORE_CUTOFF));

    expect(deadEntry(swapped).court).toBeNull();
    expect(deadEntry(swapped).pinned).toBe(false);
    expect(deadEntry(swapped).status).toBe('WITHDRAWN');
    expect(liveEntry(swapped, 'alice').court).toBe(partnerCourt);
    expect(liveEntry(swapped, partner).court).toBe(aliceCourt);
  });

  it('produces no court change for a player whose live court did not move', () => {
    const s = twoCourtHistory();
    const partner = s.bookings.find(
      (b) => b.status === 'CONFIRMED' && b.court !== liveEntry(s, 'alice').court,
    )!.playerId;

    // Swap alice with a partner, then swap them straight back. Everyone ends up
    // exactly where they started, so re-allocating must report no court changes.
    const there = unwrap(applyRosterAction(s, { kind: 'swap', playerA: 'alice', playerB: partner }, BEFORE_CUTOFF));
    const back = unwrap(applyRosterAction(there, { kind: 'swap', playerA: 'alice', playerB: partner }, BEFORE_CUTOFF));

    const result = reconcile(back, rankOf, BEFORE_CUTOFF);
    expect(result.courtChanges).toEqual([]);
  });
});
