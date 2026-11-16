import { describe, it, expect, vi, beforeEach } from 'vitest';

const { requireAdminMock } = vi.hoisted(() => ({ requireAdminMock: vi.fn() }));
vi.mock('../../src/infra/auth.js', () => ({
  requireAdmin: requireAdminMock,
}));

const { mutateSlotMock, removeFromSlotMock, bookSlotMock } = vi.hoisted(() => ({
  mutateSlotMock: vi.fn(),
  removeFromSlotMock: vi.fn(),
  bookSlotMock: vi.fn(),
}));
vi.mock('../../src/services/slotService.js', () => ({
  mutateSlot: mutateSlotMock,
  removeFromSlot: removeFromSlotMock,
  bookSlot: bookSlotMock,
  loadPlayers: vi.fn(),
}));

const { FakeConflictExhausted, readPlayerMock } = vi.hoisted(() => ({
  FakeConflictExhausted: class extends Error {},
  readPlayerMock: vi.fn(),
}));
vi.mock('../../src/infra/cosmos.js', () => ({
  ConflictExhausted: FakeConflictExhausted,
  containers: {
    players: { item: () => ({ read: readPlayerMock }) },
    venues: { item: () => ({ read: vi.fn() }) },
    slots: { item: () => ({ replace: vi.fn() }) },
  },
  readSlot: vi.fn(),
  writeSlot: vi.fn(),
  withEtagRetry: vi.fn(),
}));

import { rosterAction, decideSlot } from '../../src/routes/admin-roster.js';
import type { HttpRequest } from '@azure/functions';
import type { BookingEntry, PlayerDoc, SlotDoc } from '../../src/domain/types.js';

function player(id: string, over: Partial<PlayerDoc> = {}): PlayerDoc {
  return {
    id, email: `${id}@example.com`, name: id.toUpperCase(), rank: 10, categoryId: 'cat',
    status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z', ...over,
  };
}

const adminPlayer: PlayerDoc = player('admin-1', { isAdmin: true });

describe('rosterAction (route handler, mocked auth + slotService)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireAdminMock.mockResolvedValue({ player: adminPlayer });
  });

  it('refuses a move with no court and never calls mutateSlot', async () => {
    const req = {
      params: { id: 's1' },
      json: async () => ({ kind: 'move', playerId: 'p1' }), // court is missing
    } as unknown as HttpRequest;

    const res = await rosterAction(req);

    expect(res.status).toBe(400);
    expect(mutateSlotMock).not.toHaveBeenCalled();
  });

  it('accepts a well-formed move and reaches mutateSlot', async () => {
    mutateSlotMock.mockResolvedValue({ slot: { id: 's1' } });

    const req = {
      params: { id: 's1' },
      json: async () => ({ kind: 'move', playerId: 'p1', court: 2 }),
    } as unknown as HttpRequest;

    const res = await rosterAction(req);

    expect(res.status).toBe(200);
    expect(mutateSlotMock).toHaveBeenCalledTimes(1);
  });

  it('refuses an unpin with no playerId and never calls mutateSlot', async () => {
    const req = {
      params: { id: 's1' },
      json: async () => ({ kind: 'unpin' }), // playerId is missing
    } as unknown as HttpRequest;

    const res = await rosterAction(req);

    expect(res.status).toBe(400);
    expect((res.jsonBody as { error: string }).error).toBe('playerId is required');
    expect(mutateSlotMock).not.toHaveBeenCalled();
  });

  it('accepts a well-formed unpin and reaches mutateSlot', async () => {
    mutateSlotMock.mockResolvedValue({ slot: { id: 's1' } });

    const req = {
      params: { id: 's1' },
      json: async () => ({ kind: 'unpin', playerId: 'p1' }),
    } as unknown as HttpRequest;

    const res = await rosterAction(req);

    expect(res.status).toBe(200);
    expect(mutateSlotMock).toHaveBeenCalledTimes(1);
  });
});

describe('rosterAction — add', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireAdminMock.mockResolvedValue({ player: adminPlayer });
  });

  function add(body: Record<string, unknown>): HttpRequest {
    return { params: { id: 's1' }, json: async () => ({ kind: 'add', ...body }) } as unknown as HttpRequest;
  }

  it('books an approved player as the admin, and reports where they landed', async () => {
    const hana = player('hana');
    readPlayerMock.mockResolvedValue({ resource: hana });
    bookSlotMock.mockResolvedValue({ status: 'WAITLISTED', position: 1 });

    const res = await rosterAction(add({ playerId: 'hana' }));

    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ status: 'WAITLISTED', position: 1 });
    expect(bookSlotMock).toHaveBeenCalledWith('s1', hana, expect.any(Date), { byAdmin: true });
  });

  it('refuses a player who is not approved, without booking them', async () => {
    readPlayerMock.mockResolvedValue({ resource: player('pat', { status: 'PENDING' }) });

    const res = await rosterAction(add({ playerId: 'pat' }));

    expect(res.status).toBe(409);
    expect(bookSlotMock).not.toHaveBeenCalled();
  });

  it('answers 404 for a player who does not exist', async () => {
    readPlayerMock.mockResolvedValue({ resource: undefined });

    const res = await rosterAction(add({ playerId: 'ghost' }));

    expect(res.status).toBe(404);
    expect(bookSlotMock).not.toHaveBeenCalled();
  });

  it('refuses an add with no playerId before looking anyone up', async () => {
    const res = await rosterAction(add({}));

    expect(res.status).toBe(400);
    expect(readPlayerMock).not.toHaveBeenCalled();
  });

  it('passes a refusal from the booking rules back as a conflict', async () => {
    readPlayerMock.mockResolvedValue({ resource: player('hana') });
    bookSlotMock.mockResolvedValue({ error: 'already booked on this slot' });

    const res = await rosterAction(add({ playerId: 'hana' }));

    expect(res.status).toBe(409);
    expect((res.jsonBody as { error: string }).error).toBe('already booked on this slot');
  });
});

describe('decideSlot — "play anyway" is only a decision about an UNDER_STRENGTH slot', () => {
  function booking(playerId: string, over: Partial<BookingEntry> = {}): BookingEntry {
    return {
      playerId, bookedAt: '2026-09-01T10:00:00.000Z', status: 'CONFIRMED',
      court: 1, pinned: false, withdrawnAt: null, removedBy: null, ...over,
    };
  }

  /** The spec's worked example: 3 courts x 5, fifteen confirmed, five weeks out. */
  function slot(over: Partial<SlotDoc> = {}): SlotDoc {
    return {
      id: 's1', venueId: 'v', venueName: 'V',
      startsAt: '2026-10-08T18:00:00.000Z', endsAt: '2026-10-08T20:00:00.000Z',
      courtCount: 3, maxPerCourt: 5, minPerCourt: 4,
      status: 'ALLOCATED', allocatedAt: '2026-09-01T00:00:00.000Z', courtsReleased: 0,
      bookings: Array.from({ length: 15 }, (_, i) => booking(`q${i}`)),
      ...over,
    };
  }

  beforeEach(() => {
    vi.resetAllMocks();
    requireAdminMock.mockResolvedValue({ player: adminPlayer });
  });

  /** Runs the route's own transition against `doc`, exactly as mutateSlot would. */
  function wire(doc: SlotDoc): void {
    mutateSlotMock.mockImplementation(
      async (
        _id: string,
        transition: (s: SlotDoc, rankOf: (id: string) => number) => { slot: SlotDoc } | { error: string },
      ) => transition(doc, () => 50),
    );
  }

  function request(decision: string): HttpRequest {
    return { params: { id: 's1' }, json: async () => ({ decision }) } as unknown as HttpRequest;
  }

  it('refuses playAnyway on a full, ALLOCATED, pre-cutoff slot instead of collapsing it to one court', async () => {
    // C2 reproduction B: ignoreMinimum is one of the two arms that make a court
    // release permanent, so an un-gated playAnyway drops courtCount 3 -> 1 and
    // capacity 15 -> 5 against 15 confirmed players, weeks before the cutoff.
    wire(slot({ status: 'ALLOCATED' }));

    const res = await decideSlot(request('playAnyway'));

    expect(res.status).toBe(409);
    expect((res.jsonBody as { error: string }).error).toMatch(/under.?strength/i);
  });

  it('refuses playAnyway on an OPEN slot', async () => {
    wire(slot({ status: 'OPEN', allocatedAt: null }));

    const res = await decideSlot(request('playAnyway'));

    expect(res.status).toBe(409);
  });

  it('still accepts playAnyway on an UNDER_STRENGTH slot — the decision it exists to answer', async () => {
    wire(slot({ status: 'UNDER_STRENGTH', bookings: [booking('q0'), booking('q1'), booking('q2')] }));

    const res = await decideSlot(request('playAnyway'));

    expect(res.status).toBe(200);
    expect(mutateSlotMock).toHaveBeenCalledWith(
      's1', expect.any(Function), expect.objectContaining({ ignoreMinimum: true }),
    );
  });
});
