import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Freeze today, for the tests whose answer depends on it: what a member is
 * shown is measured from the current week, so a fixture of fixed dates means a
 * suite that would start failing on its own a week after it was written. Only
 * Date is faked — the timers these handlers do not use are left alone.
 */
function today(at: string | Date): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(at));
}

/** Stands in for the real requireApproved: 403 unless the player is APPROVED. */
function guardFor(p: PlayerDoc) {
  return p.status === 'APPROVED'
    ? { player: p }
    : { response: { status: 403, jsonBody: { error: 'your registration is not approved yet' } } };
}

afterEach(() => { vi.useRealTimers(); });

const { queryMock, readSlotMock, playersQueryMock } = vi.hoisted(() => ({
  queryMock: vi.fn(), readSlotMock: vi.fn(), playersQueryMock: vi.fn(),
}));
vi.mock('../../src/infra/cosmos.js', () => ({
  containers: {
    slots: { items: { query: queryMock } },
    players: { items: { query: playersQueryMock } },
  },
  readSlot: readSlotMock,
}));

const { requireApprovedMock, requirePlayerMock } = vi.hoisted(() => ({
  requireApprovedMock: vi.fn(), requirePlayerMock: vi.fn(),
}));
vi.mock('../../src/infra/auth.js', () => ({
  requireApproved: requireApprovedMock,
  requirePlayer: requirePlayerMock,
}));

import { slotSummary, slotDetailFor, myBookings, getSlot, listSlots } from '../../src/routes/slots.js';
import type { BookingEntry, PlayerDoc, SlotDoc } from '../../src/domain/types.js';
import type { HttpRequest } from '@azure/functions';

function booking(playerId: string, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId, bookedAt: '2026-09-01T10:00:00.000Z', status: 'CONFIRMED',
    court: null, pinned: false, withdrawnAt: null, removedBy: null, ...over,
  };
}

const slot: SlotDoc = {
  id: 's1', venueId: 'venue-a', venueName: 'Venue A',
  startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
  courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
  status: 'ALLOCATED', allocatedAt: '2026-09-05T00:00:00.000Z', courtsReleased: 0,
  bookings: [
    booking('a', { court: 1 }), booking('b', { court: 1 }),
    booking('c', { court: 2 }), booking('w', { status: 'WAITLISTED' }),
    booking('gone', { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T00:00:00.000Z' }),
  ],
};

function player(id: string, over: Partial<PlayerDoc> = {}): PlayerDoc {
  return {
    id, email: `${id}@example.com`, name: id.toUpperCase(), rank: 10, categoryId: 'cat',
    status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z', ...over,
  };
}

const players = new Map(['a', 'b', 'c', 'w'].map((id) => [id, player(id)]));

describe('slotSummary', () => {
  it('counts live bookings and exposes the derived capacity and cutoff', () => {
    expect(slotSummary(slot)).toEqual({
      id: 's1', venueName: 'Venue A',
      startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
      capacity: 10, confirmed: 3, waiting: 1, status: 'ALLOCATED',
      cutoffAt: '2026-09-07T18:00:00.000Z',
      // The slot is on Tuesday the 8th; its week began Saturday the 5th, so
      // booking opened at midnight London on Friday the 4th — 23:00 UTC on the
      // 3rd, since September is BST.
      opensAt: '2026-09-03T23:00:00.000Z',
    });
  });
});

describe('slotDetailFor', () => {
  it('shows a confirmed player their court and their court-mates only', () => {
    const detail = slotDetailFor(slot, player('a'), players, false) as Record<string, unknown>;
    expect(detail.yourStatus).toBe('CONFIRMED');
    expect(detail.yourCourt).toBe(1);
    expect(detail.courtMates).toEqual([{ name: 'B', rank: 10 }]);
    expect(detail.roster).toBeUndefined();
  });

  it('shows a waitlisted player their position and no court', () => {
    const detail = slotDetailFor(slot, player('w'), players, false) as Record<string, unknown>;
    expect(detail.yourStatus).toBe('WAITLISTED');
    expect(detail.yourCourt).toBeNull();
    expect(detail.waitlistPosition).toBe(1);
    expect(detail.courtMates).toEqual([]);
  });

  it('shows a player with no booking a bookable slot', () => {
    const detail = slotDetailFor(slot, player('nobody'), players, false) as Record<string, unknown>;
    expect(detail.yourStatus).toBeNull();
    expect(detail.courtMates).toEqual([]);
  });

  it('gives an admin the full roster including the waiting list when includeRoster is true', () => {
    const detail = slotDetailFor(slot, player('boss', { isAdmin: true }), players, true) as
      Record<string, unknown>;
    const roster = detail.roster as Array<{ playerId: string }>;
    expect(roster.map((r) => r.playerId)).toEqual(['a', 'b', 'c', 'w']);
  });

  it('withholds the roster even from an admin viewer when includeRoster is false', () => {
    // slotDetailFor must not infer permission from viewer.isAdmin itself — the
    // caller decides includeRoster from its own guard (I1).
    const detail = slotDetailFor(slot, player('boss', { isAdmin: true }), players, false) as
      Record<string, unknown>;
    expect(detail.roster).toBeUndefined();
  });

  it('never leaks another court to a non-admin', () => {
    const detail = slotDetailFor(slot, player('a'), players, false) as Record<string, unknown>;
    expect(JSON.stringify(detail)).not.toContain('"C"');
  });

  it('keeps a cancelled slot visible to a player with a live booking on it, with both statuses intact', () => {
    // Not the regression pin itself (see the `myBookings` describe block below for
    // that) — this only shows that slotSummary's status field passes through
    // unchanged when spread into slotDetailFor. Kept because it's a real, cheap
    // property in its own right, distinct from the Cosmos-query behaviour pinned
    // below.
    const cancelled: SlotDoc = { ...slot, status: 'CANCELLED' };
    const detail = slotDetailFor(cancelled, player('a'), players, false) as Record<string, unknown>;
    expect(detail.status).toBe('CANCELLED');
    expect(detail.yourStatus).toBe('CONFIRMED');
  });
});

describe('getSlot (route handler) — roster is gated on the guard, not on isAdmin alone', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    readSlotMock.mockResolvedValue(slot);
    playersQueryMock.mockImplementation(
      (spec: { query: string; parameters?: { name: string; value: unknown }[] }) => {
        const ids = (spec.parameters?.find((p) => p.name === '@ids')?.value as string[] | undefined) ?? [];
        return {
          fetchAll: async () => ({
            resources: ids.map((id) => players.get(id)).filter((p): p is PlayerDoc => p !== undefined),
          }),
        };
      },
    );
    queryMock.mockReturnValue({ fetchAll: async () => ({ resources: [slot] }) });
  });

  it('gives an APPROVED admin the roster', async () => {
    requireApprovedMock.mockResolvedValue(guardFor(player('boss', { isAdmin: true, status: 'APPROVED' })));
    const res = await getSlot({ params: { id: 's1' } } as unknown as HttpRequest);
    const body = res.jsonBody as Record<string, unknown>;
    expect(body.roster).toBeDefined();
  });

  it('withholds the roster from a DEACTIVATED admin — and now refuses the read outright', async () => {
    requireApprovedMock.mockResolvedValue(guardFor(player('boss', { isAdmin: true, status: 'DEACTIVATED' })));
    const res = await getSlot({ params: { id: 's1' } } as unknown as HttpRequest);
    const body = res.jsonBody as Record<string, unknown>;
    expect(res.status).toBe(403);
    expect(body.roster).toBeUndefined();
  });

  it('withholds the roster from a REJECTED admin — and now refuses the read outright', async () => {
    requireApprovedMock.mockResolvedValue(guardFor(player('boss', { isAdmin: true, status: 'REJECTED' })));
    const res = await getSlot({ params: { id: 's1' } } as unknown as HttpRequest);
    const body = res.jsonBody as Record<string, unknown>;
    expect(res.status).toBe(403);
    expect(body.roster).toBeUndefined();
  });

  it('leaks no court-mates — names and ranks — to a DEACTIVATED player who still holds a booking', async () => {
    // slotDetailFor's `base` is unconditional and carries courtMates:
    // "Name (rank N)" for every other confirmed player on the viewer's court.
    // The roster gate never covered it, so the read itself has to be gated.
    requireApprovedMock.mockResolvedValue(guardFor(player('a', { status: 'DEACTIVATED' })));
    const res = await getSlot({ params: { id: 's1' } } as unknown as HttpRequest);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.jsonBody)).not.toContain('rank');
  });

  it('refuses a PENDING player, who has /api/me for their status instead', async () => {
    requireApprovedMock.mockResolvedValue(guardFor(player('nobody', { status: 'PENDING' })));
    expect((await getSlot({ params: { id: 's1' } } as unknown as HttpRequest)).status).toBe(403);
    expect((await listSlots({} as unknown as HttpRequest)).status).toBe(403);
  });

  it('lists slots for an APPROVED player', async () => {
    requireApprovedMock.mockResolvedValue(guardFor(player('a')));
    // Fixed, because what a member is shown now depends on today's date: the
    // fixture slot is on Tuesday 8 September, and this puts "today" in the same
    // week. Without the clock this test would start failing of its own accord
    // the week after it was written.
    today('2026-09-07T09:00:00.000Z');
    const res = await listSlots({} as unknown as HttpRequest);
    expect(res.status).toBe(200);
    expect((res.jsonBody as { slots: unknown[] }).slots).toHaveLength(1);
  });
});

/**
 * The two-week window. A member sees the week in progress and the one after it;
 * an admin, who has to build the calendar, sees the lot.
 */
describe('listSlots — how far ahead a member may look', () => {
  // Saturday 5 September 2026 begins the week; Sunday the 6th is inside it.
  const NOW = new Date('2026-09-06T12:00:00.000Z');

  const at = (day: string, id: string): SlotDoc => ({
    ...slot, id, startsAt: `${day}T18:00:00.000Z`, endsAt: `${day}T20:00:00.000Z`,
    bookings: [],
  });

  const FIXTURE = [
    at('2026-09-09', 'this-week'),   // Wednesday, the current week
    at('2026-09-11', 'week-ends'),   // Friday, the last day of it
    at('2026-09-12', 'next-week'),   // Saturday, the first day of the next
    at('2026-09-18', 'next-ends'),   // Friday, the last day of the next
    at('2026-09-19', 'too-far'),     // Saturday, the week after that
  ];

  const idsFor = async (viewer: PlayerDoc): Promise<string[]> => {
    requireApprovedMock.mockResolvedValue(guardFor(viewer));
    const res = await listSlots({} as unknown as HttpRequest);
    return (res.jsonBody as { slots: Array<{ id: string }> }).slots.map((s) => s.id);
  };

  beforeEach(() => {
    vi.resetAllMocks();
    today(NOW);
    queryMock.mockReturnValue({ fetchAll: async () => ({ resources: FIXTURE }) });
  });

  it('stops a member at the end of next week', async () => {
    expect(await idsFor(player('a')))
      .toEqual(['this-week', 'week-ends', 'next-week', 'next-ends']);
  });

  it('keeps the whole calendar for an admin', async () => {
    expect(await idsFor(player('boss', { isAdmin: true })))
      .toEqual(FIXTURE.map((s) => s.id));
  });

  it('holds an admin whose account is not approved to the member window', async () => {
    // The guard rejects a DEACTIVATED account before this route runs, so the
    // guard is deliberately bypassed here: isAdmin alone is not a permission,
    // and this pins the second half of that test the way getSlot pins its own.
    requireApprovedMock.mockResolvedValue({
      player: player('boss', { isAdmin: true, status: 'DEACTIVATED' }),
    });
    const res = await listSlots({} as unknown as HttpRequest);
    expect((res.jsonBody as { slots: unknown[] }).slots).toHaveLength(4);
  });

  it('tells every slot when its own week opened', async () => {
    requireApprovedMock.mockResolvedValue(guardFor(player('a')));
    const res = await listSlots({} as unknown as HttpRequest);
    const slots = (res.jsonBody as { slots: Array<{ id: string; opensAt: string }> }).slots;
    // This week opened on Friday the 4th, next week opens on Friday the 11th —
    // both at midnight London, which is 23:00 UTC the day before in BST.
    expect(slots.map((s) => [s.id, s.opensAt])).toEqual([
      ['this-week', '2026-09-03T23:00:00.000Z'],
      ['week-ends', '2026-09-03T23:00:00.000Z'],
      ['next-week', '2026-09-10T23:00:00.000Z'],
      ['next-ends', '2026-09-10T23:00:00.000Z'],
    ]);
  });
});

describe('myBookings (route handler, mocked Cosmos + auth)', () => {
  // A cancelled slot and a live one, exactly as containers.slots.items.query would
  // return them from Cosmos. The player holds a CONFIRMED booking on both.
  const FIXTURE: SlotDoc[] = [
    { ...slot, id: 's-live', status: 'ALLOCATED' },
    { ...slot, id: 's-cancelled', status: 'CANCELLED' },
  ];

  beforeEach(() => {
    vi.resetAllMocks();
    // Stands in for Cosmos: applies the one WHERE-clause shape these routes use,
    // so this test is sensitive to the query text myBookings actually sends —
    // not just to whatever fixture we hand it.
    queryMock.mockImplementation((spec: { query: string }) => {
      const excludesCancelled = spec.query.includes('c.status != "CANCELLED"');
      const resources = FIXTURE.filter((s) => !(excludesCancelled && s.status === 'CANCELLED'));
      return { fetchAll: async () => ({ resources }) };
    });
    // myBookings names the viewer's court-mates, so it loads players too. The
    // tests that care about those names replace this.
    playersQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
    requireApprovedMock.mockResolvedValue({ player: player('a') });
  });

  it('gives a booked player their court-mates on the card payload', async () => {
    // The card shows "Court 1 · B" where it used to show a head-count, so the
    // list route has to carry the same court-mates the detail route does.
    playersQueryMock.mockReturnValue({
      fetchAll: async () => ({ resources: [player('a'), player('b'), player('c')] }),
    });

    const res = await myBookings({} as unknown as HttpRequest);
    const body = res.jsonBody as {
      bookings: Array<{ id: string; yourCourt: number | null; courtMates: { name: string }[] }>;
    };

    const row = body.bookings.find((b) => b.id === 's-live')!;
    expect(row.yourCourt).toBe(1);
    expect(row.courtMates.map((m) => m.name)).toEqual(['B']);
  });

  it('includes a cancelled slot the player still holds a live booking on, with both statuses intact', async () => {
    const res = await myBookings({} as unknown as HttpRequest);
    const body = res.jsonBody as { bookings: Array<Record<string, unknown>> };

    const row = body.bookings.find((b) => b.id === 's-cancelled');
    expect(row).toBeDefined();
    expect(row?.status).toBe('CANCELLED');
    expect(row?.yourStatus).toBe('CONFIRMED');
  });
});
