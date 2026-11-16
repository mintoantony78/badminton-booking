import { describe, it, expect } from 'vitest';
import { reconcile } from '../../src/domain/booking.js';
import type { BookingEntry, SlotDoc } from '../../src/domain/types.js';

const BEFORE_CUTOFF = new Date('2026-09-07T10:00:00.000Z');
const AFTER_CUTOFF = new Date('2026-09-08T10:00:00.000Z');

const RANKS: Record<string, number> = {
  asha: 2, cy: 3, eve: 10, gus: 12, ivy: 15,
  jo: 60, hal: 65, fay: 70, di: 75, ben: 80,
  lu: 72, kip: 5, mo: 9,
};
const rankOf = (id: string): number => RANKS[id] ?? 100;

function booking(playerId: string, minute: number, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId,
    bookedAt: `2026-09-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
    status: 'CONFIRMED', court: null, pinned: false, withdrawnAt: null, removedBy: null,
    ...over,
  };
}

function slot(bookings: BookingEntry[], over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 'slot_2026-09-08T1900_venue-a',
    venueId: 'venue-a', venueName: 'Venue A',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
    status: 'OPEN', allocatedAt: null, courtsReleased: 0,
    bookings,
    ...over,
  };
}

const TEN = ['asha', 'cy', 'eve', 'gus', 'ivy', 'jo', 'hal', 'fay', 'di', 'ben'];

describe('reconcile — allocation on fill', () => {
  it('groups a full slot without finalising it before the cutoff', () => {
    const s = slot(TEN.map((id, i) => booking(id, i)));
    const result = reconcile(s, rankOf, BEFORE_CUTOFF);

    // Filling the slot no longer settles it: with a day of withdrawals still
    // possible, these are the courts it would play, not the courts it will.
    expect(result.slot.status).toBe('OPEN');
    expect(result.slot.allocatedAt).toBeNull();
    expect(result.released).toBe(0);
    // Court 1 holds the strong cluster.
    const court1 = result.slot.bookings.filter((b) => b.court === 1).map((b) => b.playerId);
    expect(court1.sort()).toEqual(['asha', 'cy', 'eve', 'gus', 'ivy']);
  });

  it('leaves a slot below one court-full OPEN and unallocated before the cutoff', () => {
    const s = slot(TEN.slice(0, 3).map((id, i) => booking(id, i)));
    const result = reconcile(s, rankOf, BEFORE_CUTOFF);
    expect(result.slot.status).toBe('OPEN');
    expect(result.slot.bookings.every((b) => b.court === null)).toBe(true);
    expect(result.courtChanges).toEqual([]);
  });

  it('reports court changes only for players who actually moved', () => {
    const allocated = slot(
      TEN.map((id, i) => booking(id, i, { court: i < 5 ? 1 : 2 })),
      { status: 'ALLOCATED', allocatedAt: BEFORE_CUTOFF.toISOString() },
    );
    const result = reconcile(allocated, rankOf, BEFORE_CUTOFF);
    expect(result.courtChanges).toEqual([]);
  });
});

describe('reconcile — provisional allocation before the cutoff', () => {
  it('allocates as soon as one court could be filled, without finalising', () => {
    const s = slot(TEN.slice(0, 4).map((id, i) => booking(id, i)));
    const result = reconcile(s, rankOf, BEFORE_CUTOFF);

    expect(result.slot.status).toBe('OPEN');
    expect(result.slot.allocatedAt).toBeNull();
    expect(result.slot.bookings.filter((b) => b.court === 1)).toHaveLength(4);
    expect(result.released).toBe(0);
  });

  it('leaves a slot with too few players alone', () => {
    const s = slot(TEN.slice(0, 3).map((id, i) => booking(id, i)));
    const result = reconcile(s, rankOf, BEFORE_CUTOFF);

    expect(result.slot.status).toBe('OPEN');
    expect(result.slot.bookings.every((b) => b.court === null)).toBe(true);
  });

  it('clears allocated courts when the roster falls back below the minimum', () => {
    const s = slot([
      booking('asha', 0, { court: 1 }),
      booking('cy', 1, { court: 1 }),
      booking('eve', 2, { court: 1 }),
      booking('gus', 3, { court: 1, status: 'WITHDRAWN', withdrawnAt: '2026-09-02T10:00:00.000Z' }),
    ]);
    const result = reconcile(s, rankOf, BEFORE_CUTOFF);

    expect(result.slot.status).toBe('OPEN');
    expect(result.slot.bookings.every((b) => b.court === null)).toBe(true);
  });

  it('leaves an admin pin standing when it clears allocated courts', () => {
    const s = slot([
      booking('asha', 0, { court: 2, pinned: true }),
      booking('cy', 1, { court: 1 }),
      booking('eve', 2, { court: 1 }),
    ]);
    const result = reconcile(s, rankOf, BEFORE_CUTOFF);

    const asha = result.slot.bookings.find((b) => b.playerId === 'asha')!;
    expect(asha.court).toBe(2);
    expect(asha.pinned).toBe(true);
    expect(result.slot.bookings.find((b) => b.playerId === 'cy')!.court).toBeNull();
  });

  it('finalises at the cutoff, from a slot that was already grouped', () => {
    const s = slot(TEN.slice(0, 8).map((id, i) => booking(id, i, { court: i < 4 ? 1 : 2 })));
    const result = reconcile(s, rankOf, AFTER_CUTOFF, { finalise: true });

    expect(result.slot.status).toBe('ALLOCATED');
    expect(result.slot.allocatedAt).toBe(AFTER_CUTOFF.toISOString());
  });
});

describe('reconcile — promotion into freed seats', () => {
  it('promotes the best rank fit, not the longest wait', () => {
    // Ivy has withdrawn from court 1; Lu waited longest but Kip fits best.
    const bookings = [
      ...TEN.filter((id) => id !== 'ivy').map((id, i) => booking(id, i)),
      booking('ivy', 4, { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T10:00:00.000Z' }),
      booking('lu', 20, { status: 'WAITLISTED' }),
      booking('kip', 21, { status: 'WAITLISTED' }),
      booking('mo', 22, { status: 'WAITLISTED' }),
    ];
    const result = reconcile(slot(bookings, { status: 'ALLOCATED' }), rankOf, BEFORE_CUTOFF);

    expect(result.promoted).toEqual(['kip']);
    const kip = result.slot.bookings.find((b) => b.playerId === 'kip')!;
    expect(kip.status).toBe('CONFIRMED');
    expect(result.slot.bookings.find((b) => b.playerId === 'lu')!.status).toBe('WAITLISTED');
  });

  it('promotes nobody when the roster is already full', () => {
    const bookings = [
      ...TEN.map((id, i) => booking(id, i)),
      booking('kip', 21, { status: 'WAITLISTED' }),
    ];
    expect(reconcile(slot(bookings), rankOf, BEFORE_CUTOFF).promoted).toEqual([]);
  });
});

describe('reconcile — the cutoff', () => {
  it('allocates an unfilled slot once the cutoff has passed', () => {
    const s = slot(TEN.slice(0, 8).map((id, i) => booking(id, i)));
    const result = reconcile(s, rankOf, AFTER_CUTOFF, { finalise: true });
    expect(result.slot.status).toBe('ALLOCATED');
    expect(result.slot.bookings.filter((b) => b.court !== null)).toHaveLength(8);
  });

  it('marks a slot UNDER_STRENGTH when too few confirmed at the cutoff', () => {
    const s = slot(TEN.slice(0, 3).map((id, i) => booking(id, i)));
    const result = reconcile(s, rankOf, AFTER_CUTOFF, { finalise: true });
    expect(result.slot.status).toBe('UNDER_STRENGTH');
    expect(result.underStrength).toBe(true);
    expect(result.slot.bookings.every((b) => b.court === null)).toBe(true);
  });

  it('opens one court for an UNDER_STRENGTH slot when the admin plays anyway', () => {
    const s = slot(TEN.slice(0, 3).map((id, i) => booking(id, i)), { status: 'UNDER_STRENGTH' });
    const result = reconcile(s, rankOf, AFTER_CUTOFF, { ignoreMinimum: true });
    expect(result.slot.status).toBe('ALLOCATED');
    expect(result.slot.bookings.filter((b) => b.court === 1)).toHaveLength(3);
  });
});

describe('reconcile — permanent court release', () => {
  it('reduces courtCount and accumulates courtsReleased', () => {
    // 3-court slot, only 5 confirmed at the cutoff: one court opens, two released.
    const s = slot(TEN.slice(0, 5).map((id, i) => booking(id, i)), { courtCount: 3 });
    const result = reconcile(s, rankOf, AFTER_CUTOFF, { finalise: true });

    expect(result.released).toBe(2);
    expect(result.slot.courtCount).toBe(1);
    expect(result.slot.courtsReleased).toBe(2);
  });

  it('does not re-open a released court when the admin adds a player later', () => {
    // After the release above, courtCount is 1. Adding players must not grow it back.
    const afterRelease = slot(
      TEN.slice(0, 9).map((id, i) => booking(id, i)),
      { courtCount: 1, courtsReleased: 2, status: 'ALLOCATED' },
    );
    const result = reconcile(afterRelease, rankOf, AFTER_CUTOFF);

    expect(result.slot.courtCount).toBe(1);
    expect(result.released).toBe(0);
    expect(result.slot.bookings.filter((b) => b.court === 1)).toHaveLength(9);
  });

  it('leaves confirmed players in place when a release drops capacity below the roster', () => {
    // 11 confirmed on a 3x5 slot at the cutoff: 2 courts open (6/5), 1 released,
    // courtCount drops to 2 so capacity becomes 10 — below the 11 already confirmed.
    const ids = [...TEN, 'kip'];
    const s = slot(ids.map((id, i) => booking(id, i)), { courtCount: 3 });
    const result = reconcile(s, rankOf, AFTER_CUTOFF, { finalise: true });

    expect(result.slot.courtCount).toBe(2);
    expect(result.slot.bookings.filter((b) => b.status === 'CONFIRMED')).toHaveLength(11);
    expect(result.slot.bookings.filter((b) => b.court !== null)).toHaveLength(11);
  });
});

describe('reconcile — pins', () => {
  it('keeps a pinned player on their court', () => {
    const bookings = TEN.map((id, i) => booking(id, i, { court: i < 5 ? 1 : 2 }));
    bookings[0] = booking('asha', 0, { court: 2, pinned: true });
    const result = reconcile(slot(bookings, { status: 'ALLOCATED' }), rankOf, BEFORE_CUTOFF);
    expect(result.slot.bookings.find((b) => b.playerId === 'asha')!.court).toBe(2);
  });
});

describe('reconcile — purity', () => {
  it('does not mutate the slot it was given', () => {
    const s = slot(TEN.map((id, i) => booking(id, i)));
    const snapshot = JSON.stringify(s);
    reconcile(s, rankOf, BEFORE_CUTOFF);
    expect(JSON.stringify(s)).toBe(snapshot);
  });
});
