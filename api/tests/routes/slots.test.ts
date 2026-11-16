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
const { requireApprovedMock, requirePlayerMock } = vi.hoisted(() => ({
  requireApprovedMock: vi.fn(), requirePlayerMock: vi.fn(),
}));
vi.mock('../../src/infra/auth.js', () => ({
  requireApproved: requireApprovedMock,
  requirePlayer: requirePlayerMock,
}));

import { slotSummary, slotDetailFor, myBookings, getSlot, listSlots } from '../../src/routes/slots.js';
import type { BookingEntry, PlayerDoc, SlotDoc } from '../../src/domain/types.js';
import type { HttpRequest } from '../../src/infra/http.js';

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
      id: 's1', venueId: 'venue-a', venueName: 'Venue A',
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

/**
 * The two-week window. A member sees the week in progress and the one after it;
 * an admin, who has to build the calendar, sees the lot.
 */