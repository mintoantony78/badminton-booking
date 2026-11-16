import { describe, it, expect, vi, beforeEach } from 'vitest';

const { readSlotMock, writeSlotMock, playersQueryMock } = vi.hoisted(() => ({
  readSlotMock: vi.fn(),
  writeSlotMock: vi.fn(),
  playersQueryMock: vi.fn(),
}));

// withEtagRetry and ConflictExhausted are taken from the real module: withEtagRetry
// only ever calls the read/mutate/write closures it's given (never touches
// containers itself), so it is safe — and necessary — to exercise the genuine
// retry-then-throw behaviour here rather than re-implement it. readSlot and
// writeSlot are replaced so no real Cosmos calls happen.
vi.mock('../../src/infra/cosmos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/infra/cosmos.js')>();
  return {
    withEtagRetry: actual.withEtagRetry,
    ConflictExhausted: actual.ConflictExhausted,
    readSlot: readSlotMock,
    writeSlot: writeSlotMock,
    containers: {
      players: { items: { query: playersQueryMock } },
      venues: { item: () => ({ read: vi.fn() }) },
      slots: { item: () => ({ replace: vi.fn() }) },
    },
  };
});

const { requireAdminMock } = vi.hoisted(() => ({ requireAdminMock: vi.fn() }));
vi.mock('../../src/infra/auth.js', () => ({
  requireAdmin: requireAdminMock,
}));

const { queueEmailMock } = vi.hoisted(() => ({ queueEmailMock: vi.fn() }));
vi.mock('../../src/infra/email.js', () => ({
  queueEmail: queueEmailMock,
}));

import { editSlot, cancelSlot } from '../../src/routes/admin-slots.js';
import type { HttpRequest } from '@azure/functions';
import type { BookingEntry, PlayerDoc, SlotDoc } from '../../src/domain/types.js';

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
    bookings, _etag: 'etag-1', ...over,
  };
}

function player(id: string, over: Partial<PlayerDoc> = {}): PlayerDoc {
  return {
    id, email: `${id}@example.com`, name: id.toUpperCase(), rank: 10, categoryId: 'cat',
    status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z', ...over,
  };
}

const adminPlayer: PlayerDoc = player('admin-1', { isAdmin: true });

describe('editSlot (route handler, mocked Cosmos + auth)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireAdminMock.mockResolvedValue({ player: adminPlayer });
    writeSlotMock.mockResolvedValue(undefined);
  });

  it('never evicts a confirmed player, even when the edit shrinks capacity below the confirmed count', async () => {
    // 10 confirmed players over 2 courts at maxPerCourt 5 = capacity 10.
    const original = slot(
      Array.from({ length: 10 }, (_, i) => booking(`p${i}`, { court: i < 5 ? 1 : 2 })),
    );
    readSlotMock.mockResolvedValue(original);

    const req = {
      params: { id: 's1' },
      json: async () => ({ maxPerCourt: 3, minPerCourt: 3 }), // shrinks capacity to 6, below the 10 confirmed
    } as unknown as HttpRequest;

    const res = await editSlot(req);

    expect(res.status).toBe(200);
    const body = res.jsonBody as { slot: SlotDoc; overCapacity: number };

    // The edit is accepted and reports the overage rather than fixing it silently.
    expect(body.overCapacity).toBe(4);

    // Nobody's booking status changed — no confirmed player was demoted or removed.
    expect(body.slot.bookings.map((b) => b.status)).toEqual(
      original.bookings.map(() => 'CONFIRMED'),
    );
    expect(body.slot.bookings.every((b) => b.status === 'CONFIRMED')).toBe(true);

    // The new configuration was actually persisted, under If-Match on the etag we read.
    expect(body.slot.maxPerCourt).toBe(3);
    expect(writeSlotMock).toHaveBeenCalledWith(
      expect.objectContaining({ maxPerCourt: 3, minPerCourt: 3 }),
      'etag-1',
    );
  });

  it('returns 409 rather than throwing when every write attempt hits a stale etag', async () => {
    const original = slot([booking('p1')]);
    readSlotMock.mockResolvedValue(original);
    writeSlotMock.mockRejectedValue({ code: 412 });

    const req = {
      params: { id: 's1' },
      json: async () => ({ maxPerCourt: 6 }),
    } as unknown as HttpRequest;

    const res = await editSlot(req);

    expect(res.status).toBe(409);
    // withEtagRetry's default is 5 attempts before it gives up.
    expect(writeSlotMock).toHaveBeenCalledTimes(5);
  });

  it('marks a finished slot free under If-Match, leaving its roster exactly as it was', async () => {
    const finished = slot([booking('p1', { court: 1 }), booking('p2', { court: 1 })], { status: 'COMPLETED' });
    readSlotMock.mockResolvedValue(finished);

    const res = await editSlot({ params: { id: 's1' }, json: async () => ({ free: true }) } as unknown as HttpRequest);

    expect(res.status).toBe(200);
    expect(writeSlotMock).toHaveBeenCalledWith({ ...finished, free: true }, 'etag-1');
  });

  it('refuses a free that is not true or false, writing nothing', async () => {
    readSlotMock.mockResolvedValue(slot([]));
    const res = await editSlot({ params: { id: 's1' }, json: async () => ({ free: 1 }) } as unknown as HttpRequest);
    expect(res.status).toBe(400);
    expect(writeSlotMock).not.toHaveBeenCalled();
  });
});

describe('cancelSlot (route handler, mocked Cosmos + auth)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireAdminMock.mockResolvedValue({ player: adminPlayer });
    writeSlotMock.mockResolvedValue(undefined);
  });

  it('notifies confirmed and waitlisted players only, not withdrawn or removed ones', async () => {
    const original = slot([
      booking('confirmed1', { status: 'CONFIRMED', court: 1 }),
      booking('waitlisted1', { status: 'WAITLISTED' }),
      booking('withdrawn1', { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T00:00:00.000Z' }),
      booking('removed1', { status: 'REMOVED', removedBy: 'admin-1' }),
    ]);
    readSlotMock.mockResolvedValue(original);

    playersQueryMock.mockReturnValue({
      fetchAll: vi.fn().mockResolvedValue({
        resources: [
          player('confirmed1'), player('waitlisted1'), player('withdrawn1'), player('removed1'),
        ],
      }),
    });

    const req = { params: { id: 's1' } } as unknown as HttpRequest;

    const res = await cancelSlot(req);

    expect(res.status).toBe(200);
    expect(queueEmailMock).toHaveBeenCalledTimes(2);

    const notified = queueEmailMock.mock.calls.map((call) => call[0]);
    expect(notified).toContain('confirmed1@example.com');
    expect(notified).toContain('waitlisted1@example.com');
    expect(notified).not.toContain('withdrawn1@example.com');
    expect(notified).not.toContain('removed1@example.com');

    for (const call of queueEmailMock.mock.calls) {
      expect(call[1]).toBe('SLOT_CANCELLED');
    }
  });

  it('returns 409 rather than throwing when every write attempt hits a stale etag', async () => {
    const original = slot([booking('p1')]);
    readSlotMock.mockResolvedValue(original);
    writeSlotMock.mockRejectedValue({ code: 412 });

    const req = { params: { id: 's1' } } as unknown as HttpRequest;

    const res = await cancelSlot(req);

    expect(res.status).toBe(409);
    expect(writeSlotMock).toHaveBeenCalledTimes(5);
    // The write never succeeded, so nobody should have been emailed.
    expect(queueEmailMock).not.toHaveBeenCalled();
  });
});
