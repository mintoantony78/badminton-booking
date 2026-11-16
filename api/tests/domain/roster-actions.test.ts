import { describe, it, expect } from 'vitest';
import { applyRosterAction, reconcile } from '../../src/domain/booking.js';
import type { BookingEntry, SlotDoc } from '../../src/domain/types.js';

/** Well before every fixture's cutoff (startsAt - 24h); the exact value never
 * decides an outcome by itself except in the tests that say so explicitly. */
const NOW = new Date('2026-09-01T12:00:00.000Z');

function booking(playerId: string, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId, bookedAt: '2026-09-01T10:00:00.000Z', status: 'CONFIRMED',
    court: null, pinned: false, withdrawnAt: null, removedBy: null, ...over,
  };
}

function slot(bookings: BookingEntry[], over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 's1', venueId: 'v', venueName: 'V',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
    status: 'ALLOCATED', allocatedAt: '2026-09-05T00:00:00.000Z', courtsReleased: 0,
    bookings, ...over,
  };
}

const TEN = slot(Array.from({ length: 10 }, (_, i) =>
  booking(`p${i}`, { court: i < 5 ? 1 : 2 })));

describe('applyRosterAction — move', () => {
  it('moves a player and pins them there', () => {
    // 9 confirmed, so court 2 has a spare seat.
    const nine = slot(TEN.bookings.slice(0, 9));
    const result = applyRosterAction(nine, { kind: 'move', playerId: 'p0', court: 2 }, NOW);
    expect('slot' in result).toBe(true);
    if ('slot' in result) {
      const moved = result.slot.bookings.find((b) => b.playerId === 'p0')!;
      expect(moved.court).toBe(2);
      expect(moved.pinned).toBe(true);
    }
  });

  it('refuses a move onto a court that is already at the maximum', () => {
    // 10 confirmed across 2 courts means maxAllowed is 5, and court 2 holds 5.
    // Moving p0 there would make it 6.
    expect(applyRosterAction(TEN, { kind: 'move', playerId: 'p0', court: 2 }, NOW))
      .toEqual({ error: 'that court would hold more players than the maximum allows' });
  });

  it('allows a move onto a court with room', () => {
    // Only 9 confirmed, so court 2 holds 4 and has a seat spare.
    const nine = slot(TEN.bookings.slice(0, 9));
    const result = applyRosterAction(nine, { kind: 'move', playerId: 'p0', court: 2 }, NOW);
    expect('slot' in result).toBe(true);
  });

  it('refuses a court number the slot does not have', () => {
    expect(applyRosterAction(TEN, { kind: 'move', playerId: 'p0', court: 3 }, NOW))
      .toEqual({ error: 'this slot has 2 courts' });
  });

  it('refuses to move a player who is not confirmed', () => {
    const withWaiter = slot([...TEN.bookings, booking('w', { status: 'WAITLISTED' })]);
    expect(applyRosterAction(withWaiter, { kind: 'move', playerId: 'w', court: 1 }, NOW))
      .toEqual({ error: 'that player is not confirmed on this slot' });
  });
});

describe('applyRosterAction — move only rejects a court pin when allocation will actually run', () => {
  // An OPEN 3x5 slot, minPerCourt 4, three weeks out. Allocation now begins as
  // soon as one court could be filled, so the window where reconcile will not
  // allocate is a slot below that minimum: three confirmed. There,
  // courtsOpenFor's "1 of 3 courts" reading is provisional and must not block
  // an advance pin to court 3.
  function openThreeCourts(bookings: BookingEntry[], over: Partial<SlotDoc> = {}): SlotDoc {
    return slot(bookings, {
      status: 'OPEN', allocatedAt: null, courtCount: 3, maxPerCourt: 5, minPerCourt: 4,
      ...over,
    });
  }

  const THREE = Array.from({ length: 3 }, (_, i) => booking(`r${i}`));
  const EIGHT = Array.from({ length: 8 }, (_, i) => booking(`r${i}`));

  it('accepts and stores an advance pin on a slot too small to allocate yet', () => {
    const three = openThreeCourts(THREE);
    const result = applyRosterAction(three, { kind: 'move', playerId: 'r0', court: 3 }, NOW);
    expect('slot' in result).toBe(true);
    if ('slot' in result) {
      const moved = result.slot.bookings.find((b) => b.playerId === 'r0')!;
      expect(moved.court).toBe(3);
      expect(moved.pinned).toBe(true);
    }
  });

  it('keeps that advance pin through a reconcile that allocates nothing', () => {
    const pinned = applyRosterAction(openThreeCourts(THREE), { kind: 'move', playerId: 'r0', court: 3 }, NOW);
    if ('error' in pinned) throw new Error(pinned.error);

    // reconcile clears the courts of a slot it will not allocate — but a pin is
    // the admin's decision, not an allocation, so this one survives to be
    // honoured later. Accepting it above and dropping it here would be the
    // accepted-then-discarded bug this whole block exists to prevent.
    const result = reconcile(pinned.slot, () => 50, NOW);
    const moved = result.slot.bookings.find((b) => b.playerId === 'r0')!;
    expect(moved.court).toBe(3);
    expect(moved.pinned).toBe(true);
  });

  it('honours that advance pin once the slot fills and allocation actually runs', () => {
    const pinned = applyRosterAction(openThreeCourts(THREE), { kind: 'move', playerId: 'r0', court: 3 }, NOW);
    if ('error' in pinned) throw new Error(pinned.error);

    // Fill to 15 confirmed: startingCourts is then floor(15 / 4) = 3, so
    // court 3 opens and the pin stored above must be honoured.
    const filled = openThreeCourts([
      ...pinned.slot.bookings,
      ...Array.from({ length: 12 }, (_, i) => booking(`s${i}`)),
    ]);
    const result = reconcile(filled, () => 50, NOW);
    expect(result.slot.bookings.find((b) => b.playerId === 'r0')!.court).toBe(3);
  });

  it('still refuses a move where allocation does run and the named court will not open', () => {
    // Same 8-confirmed roster, but ALLOCATED — reconcile allocates on every
    // pass once a slot has allocated, regardless of fullness or cutoff — so
    // the validation this item must not undo still has to fire here.
    const eight = openThreeCourts(EIGHT, { status: 'ALLOCATED', allocatedAt: '2026-08-01T00:00:00.000Z' });
    const result = applyRosterAction(eight, { kind: 'move', playerId: 'r0', court: 3 }, NOW);
    expect(result).toEqual({
      error: "only 2 of this slot's 3 courts are in use for the current roster",
    });
  });
});

describe('applyRosterAction — swap', () => {
  it('exchanges two players courts and pins both', () => {
    const result = applyRosterAction(TEN, { kind: 'swap', playerA: 'p0', playerB: 'p9' }, NOW);
    if ('slot' in result) {
      const a = result.slot.bookings.find((b) => b.playerId === 'p0')!;
      const b = result.slot.bookings.find((b) => b.playerId === 'p9')!;
      expect(a.court).toBe(2);
      expect(b.court).toBe(1);
      expect(a.pinned && b.pinned).toBe(true);
    }
  });

  it('refuses to swap a player with themselves', () => {
    expect(applyRosterAction(TEN, { kind: 'swap', playerA: 'p0', playerB: 'p0' }, NOW))
      .toEqual({ error: 'pick two different players' });
  });
});

describe('applyRosterAction — promote and demote', () => {
  it('promotes a waitlisted player to confirmed', () => {
    const s = slot([...TEN.bookings.slice(0, 9), booking('w', { status: 'WAITLISTED' })]);
    const result = applyRosterAction(s, { kind: 'promote', playerId: 'w' }, NOW);
    if ('slot' in result) {
      expect(result.slot.bookings.find((b) => b.playerId === 'w')!.status).toBe('CONFIRMED');
    }
  });

  it('pins a promotion that names a court', () => {
    const s = slot([...TEN.bookings.slice(0, 9), booking('w', { status: 'WAITLISTED' })]);
    const result = applyRosterAction(s, { kind: 'promote', playerId: 'w', court: 2 }, NOW);
    if ('slot' in result) {
      const w = result.slot.bookings.find((b) => b.playerId === 'w')!;
      expect(w.court).toBe(2);
      expect(w.pinned).toBe(true);
    }
  });

  it('demotes a confirmed player but keeps their original booking time', () => {
    const result = applyRosterAction(TEN, { kind: 'demote', playerId: 'p0' }, NOW);
    if ('slot' in result) {
      const p0 = result.slot.bookings.find((b) => b.playerId === 'p0')!;
      expect(p0.status).toBe('WAITLISTED');
      expect(p0.bookedAt).toBe('2026-09-01T10:00:00.000Z');
      expect(p0.court).toBeNull();
      expect(p0.pinned).toBe(false);
    }
  });
});

describe('applyRosterAction — promote only rejects a court pin when allocation will actually run', () => {
  // The reviewer's derivation: reconcile runs allocate() on the POST-transition
  // slot, so the promotion's own +1 confirmed player counts before the courts-
  // open arithmetic runs. 3 courts, minPerCourt 4, 7 confirmed + this promotion
  // = 8, so only floor(8 / 4) = 2 courts open.
  function thinnedAllocatedSlot(waiterId: string): SlotDoc {
    return slot(
      [
        ...Array.from({ length: 7 }, (_, i) => booking(`p${i}`)),
        booking(waiterId, { status: 'WAITLISTED' }),
      ],
      { status: 'ALLOCATED', allocatedAt: '2026-08-01T00:00:00.000Z', courtCount: 3, maxPerCourt: 5, minPerCourt: 4 },
    );
  }

  it('refuses a promote-to-court the post-transition roster will not open', () => {
    const s = thinnedAllocatedSlot('w');
    const result = applyRosterAction(s, { kind: 'promote', playerId: 'w', court: 3 }, NOW);
    expect(result).toEqual({
      error: "only 2 of this slot's 3 courts are in use for the current roster",
    });
  });

  it('still allows a promote onto a court that will be open once the promotion lands', () => {
    const s = thinnedAllocatedSlot('w');
    const result = applyRosterAction(s, { kind: 'promote', playerId: 'w', court: 2 }, NOW);
    expect('slot' in result).toBe(true);
    if ('slot' in result) {
      const w = result.slot.bookings.find((b) => b.playerId === 'w')!;
      expect(w.status).toBe('CONFIRMED');
      expect(w.court).toBe(2);
      expect(w.pinned).toBe(true);
    }
  });
});

describe('applyRosterAction — clearPins', () => {
  it('unpins everyone without changing their courts', () => {
    const pinned = slot(TEN.bookings.map((b) => ({ ...b, pinned: true })));
    const result = applyRosterAction(pinned, { kind: 'clearPins' }, NOW);
    if ('slot' in result) {
      expect(result.slot.bookings.every((b) => !b.pinned)).toBe(true);
      expect(result.slot.bookings.map((b) => b.court)).toEqual(TEN.bookings.map((b) => b.court));
    }
  });
});

describe('applyRosterAction — unpin', () => {
  it("releases one player's pin and leaves everyone else's alone", () => {
    const pinned = slot(TEN.bookings.map((b) => ({ ...b, pinned: true })));
    const result = applyRosterAction(pinned, { kind: 'unpin', playerId: 'p0' }, NOW);

    expect(result).toHaveProperty('slot');
    const after = (result as { slot: SlotDoc }).slot;
    expect(after.bookings.find((b) => b.playerId === 'p0')!.pinned).toBe(false);
    expect(after.bookings.filter((b) => b.pinned).map((b) => b.playerId))
      .toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9']);
  });

  it('hands the player back to the allocator, which regroups them by rank', () => {
    // Rank is the number in the id, so the rank split is {p0..p4} / {p5..p9}.
    // p9, the weakest, is pinned among the strongest on court 1, which has
    // pushed p4 across to court 2.
    const rankOf = (id: string): number => Number(id.slice(1));
    const displaced = slot(TEN.bookings.map((b) =>
      b.playerId === 'p9' ? { ...b, court: 1, pinned: true }
        : b.playerId === 'p4' ? { ...b, court: 2 }
          : b));

    const result = applyRosterAction(displaced, { kind: 'unpin', playerId: 'p9' }, NOW);
    expect(result).toHaveProperty('slot');
    const settled = reconcile((result as { slot: SlotDoc }).slot, rankOf, NOW).slot;

    const courtOf = (id: string): number | null => settled.bookings.find((b) => b.playerId === id)!.court;
    expect(courtOf('p9')).toBe(2);
    expect(courtOf('p4')).toBe(1);
  });

  it('refuses a player who is not confirmed on the slot', () => {
    const s = slot([...TEN.bookings.slice(0, 9), booking('w', { status: 'WAITLISTED' })]);
    expect(applyRosterAction(s, { kind: 'unpin', playerId: 'w' }, NOW))
      .toEqual({ error: 'that player is not confirmed on this slot' });
  });
});

// An admin who moves a player to the waiting list means it. The freed seat
// used to go straight back to the best-fitting waiting player — who, with
// nobody else waiting, was the player just moved — so the change undid itself,
// and after the cutoff emailed them "you have been promoted" every time.
describe('applyRosterAction — an admin demotion sticks', () => {
  const rankOf = (id: string): number => (id === 'w' ? 7 : Number(id.slice(1)));

  it('keeps the player on the waiting list with their seat left free', () => {
    const result = applyRosterAction(TEN, { kind: 'demote', playerId: 'p0' }, NOW);
    expect(result).toHaveProperty('slot');
    const settled = reconcile((result as { slot: SlotDoc }).slot, rankOf, NOW);

    expect(settled.promoted).toEqual([]);
    expect(settled.slot.bookings.find((b) => b.playerId === 'p0')!.status).toBe('WAITLISTED');
    expect(settled.slot.bookings.filter((b) => b.status === 'CONFIRMED')).toHaveLength(9);
  });

  it('gives the freed seat to someone else who is waiting, never back to the demoted player', () => {
    const withWaiter = slot([
      ...TEN.bookings,
      booking('w', { status: 'WAITLISTED', bookedAt: '2026-09-01T11:00:00.000Z' }),
    ]);
    const result = applyRosterAction(withWaiter, { kind: 'demote', playerId: 'p0' }, NOW);
    expect(result).toHaveProperty('slot');
    const settled = reconcile((result as { slot: SlotDoc }).slot, rankOf, NOW);

    expect(settled.promoted).toEqual(['w']);
    expect(settled.slot.bookings.find((b) => b.playerId === 'p0')!.status).toBe('WAITLISTED');
  });

  it('still lets the admin confirm the player again', () => {
    const demoted = applyRosterAction(TEN, { kind: 'demote', playerId: 'p0' }, NOW) as { slot: SlotDoc };
    const back = applyRosterAction(demoted.slot, { kind: 'promote', playerId: 'p0' }, NOW);

    expect(back).toHaveProperty('slot');
    expect((back as { slot: SlotDoc }).slot.bookings.find((b) => b.playerId === 'p0')!.status).toBe('CONFIRMED');
  });
});
