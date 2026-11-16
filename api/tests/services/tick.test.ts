import { describe, it, expect, vi, beforeEach } from 'vitest';

// withEtagRetry and ConflictExhausted are taken from the real module — it
// only ever calls the read/mutate/write closures it's given, so it's safe
// (and necessary) to exercise the genuine etag-retry behaviour here rather
// than re-implement it. readSlot and writeSlot are replaced so no real
// Cosmos calls happen.
const { readSlotMock, writeSlotMock, slotsQueryMock } = vi.hoisted(() => ({
  readSlotMock: vi.fn(),
  writeSlotMock: vi.fn(),
  slotsQueryMock: vi.fn(),
}));
vi.mock('../../src/infra/cosmos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/infra/cosmos.js')>();
  return {
    withEtagRetry: actual.withEtagRetry,
    ConflictExhausted: actual.ConflictExhausted,
    readSlot: readSlotMock,
    writeSlot: writeSlotMock,
    containers: {
      slots: { items: { query: slotsQueryMock } },
    },
  };
});

const { queueEmailMock, dispatchOutboxMock } = vi.hoisted(() => ({
  queueEmailMock: vi.fn(),
  dispatchOutboxMock: vi.fn(),
}));
vi.mock('../../src/infra/email.js', () => ({
  queueEmail: queueEmailMock,
  dispatchOutbox: dispatchOutboxMock,
}));

const { mutateSlotMock, loadPlayersMock } = vi.hoisted(() => ({
  mutateSlotMock: vi.fn(),
  loadPlayersMock: vi.fn(),
}));
vi.mock('../../src/services/slotService.js', () => ({
  mutateSlot: mutateSlotMock,
  loadPlayers: loadPlayersMock,
}));

const { adminEmailsMock } = vi.hoisted(() => ({ adminEmailsMock: vi.fn() }));
vi.mock('../../src/services/playerService.js', () => ({
  adminEmails: adminEmailsMock,
}));

import { terminalStatusFor, runTick } from '../../src/services/tickService.js';
import type { BookingEntry, PlayerDoc, SlotDoc } from '../../src/domain/types.js';

function slot(status: SlotDoc['status']): SlotDoc {
  return {
    id: 's1', venueId: 'v', venueName: 'V',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
    status, allocatedAt: null, courtsReleased: 0, bookings: [],
  };
}

describe('terminalStatusFor', () => {
  it('completes a slot that was allocated and has now finished', () => {
    expect(terminalStatusFor(slot('ALLOCATED'))).toBe('COMPLETED');
  });

  it('cancels an UNDER_STRENGTH slot the admin never decided on', () => {
    // Spec section 6.2: no slot may sit non-terminal forever.
    expect(terminalStatusFor(slot('UNDER_STRENGTH'))).toBe('CANCELLED');
  });

  it('completes an OPEN slot that somehow reached its end time', () => {
    expect(terminalStatusFor(slot('OPEN'))).toBe('COMPLETED');
  });
});

function booking(playerId: string, status: BookingEntry['status']): BookingEntry {
  return {
    playerId, bookedAt: '2026-09-01T10:00:00.000Z', status,
    court: null, pinned: false, withdrawnAt: null, removedBy: null,
  };
}

function player(id: string): PlayerDoc {
  return {
    id, email: `${id}@example.com`, name: id.toUpperCase(), rank: 10, categoryId: 'cat',
    status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function underStrengthSlot(over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 's1', venueId: 'v', venueName: 'Venue V',
    startsAt: '2026-09-04T08:00:00.000Z', endsAt: '2026-09-04T10:00:00.000Z',
    courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
    status: 'UNDER_STRENGTH', allocatedAt: null, courtsReleased: 0,
    bookings: [
      booking('confirmed1', 'CONFIRMED'),
      booking('waitlisted1', 'WAITLISTED'),
      booking('withdrawn1', 'WITHDRAWN'),
      booking('removed1', 'REMOVED'),
    ],
    _etag: 'etag-1',
    ...over,
  };
}

describe('runTick', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    writeSlotMock.mockResolvedValue(undefined);
    dispatchOutboxMock.mockResolvedValue({ sent: 0, failed: 0 });
    adminEmailsMock.mockResolvedValue(['admin@example.com']);
  });

  it('cancels an unanswered under-strength slot whose end time has passed, deciding the outcome from a FRESH read', async () => {
    // finishedSlots' query snapshot still says ALLOCATED — as it would if the
    // admin decided UNDER_STRENGTH only after that query ran. The write must
    // follow the fresh read's UNDER_STRENGTH, not the stale ALLOCATED status
    // the query returned, so the slot is cancelled, never wrongly completed.
    const staleFromQuery = underStrengthSlot({ status: 'ALLOCATED' });
    const fresh = underStrengthSlot({ status: 'UNDER_STRENGTH' });

    slotsQueryMock.mockImplementation((spec: { query: string }) => {
      if (spec.query.includes('c.status = "OPEN"')) {
        return { fetchAll: async () => ({ resources: [] }) };
      }
      return { fetchAll: async () => ({ resources: [staleFromQuery] }) };
    });
    readSlotMock.mockResolvedValue(fresh);

    loadPlayersMock.mockResolvedValue(new Map([
      ['confirmed1', player('confirmed1')],
      ['waitlisted1', player('waitlisted1')],
      ['withdrawn1', player('withdrawn1')],
      ['removed1', player('removed1')],
    ]));

    const now = new Date('2026-09-04T11:00:00.000Z');
    const result = await runTick(now);

    expect(result.cancelled).toBe(1);
    expect(result.completed).toBe(0);
    expect(result.slotErrors).toBe(0);
    expect(mutateSlotMock).not.toHaveBeenCalled();

    // Written as CANCELLED (from the fresh read), never COMPLETED (the stale
    // query snapshot), and under If-Match on the etag the fresh read carried.
    expect(writeSlotMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 's1', status: 'CANCELLED' }),
      'etag-1',
    );

    const notified = queueEmailMock.mock.calls.map((call) => call[0]);
    expect(notified).toContain('confirmed1@example.com');
    expect(notified).toContain('waitlisted1@example.com');
    expect(notified).toContain('admin@example.com');
    expect(notified).not.toContain('withdrawn1@example.com');
    expect(notified).not.toContain('removed1@example.com');

    for (const call of queueEmailMock.mock.calls) {
      expect(call[1]).toBe('SLOT_CANCELLED');
    }
  });

  it('does not close or email a slot a concurrent tick already closed', async () => {
    // finishedSlots' query still sees it UNDER_STRENGTH (that's why it was
    // selected), but by the time this run's fresh read happens, another tick
    // (or a replay of this one) already wrote it to CANCELLED.
    const staleFromQuery = underStrengthSlot({ status: 'UNDER_STRENGTH' });
    const alreadyClosed = underStrengthSlot({ status: 'CANCELLED', _etag: 'etag-2' });

    slotsQueryMock.mockImplementation((spec: { query: string }) => {
      if (spec.query.includes('c.status = "OPEN"')) {
        return { fetchAll: async () => ({ resources: [] }) };
      }
      return { fetchAll: async () => ({ resources: [staleFromQuery] }) };
    });
    readSlotMock.mockResolvedValue(alreadyClosed);

    const result = await runTick(new Date('2026-09-04T11:00:00.000Z'));

    expect(result.cancelled).toBe(0);
    expect(result.completed).toBe(0);
    expect(result.slotErrors).toBe(0);
    expect(writeSlotMock).not.toHaveBeenCalled();
    expect(queueEmailMock).not.toHaveBeenCalled();
    expect(loadPlayersMock).not.toHaveBeenCalled();
  });

  it('keeps processing the other slots, and still delivers the outbox, when one slot throws', async () => {
    const s1 = underStrengthSlot({ id: 's1', status: 'ALLOCATED', _etag: 'etag-s1' });
    const s2 = underStrengthSlot({ id: 's2', status: 'ALLOCATED', _etag: 'etag-s2' });
    const s3 = underStrengthSlot({ id: 's3', status: 'ALLOCATED', _etag: 'etag-s3' });

    slotsQueryMock.mockImplementation((spec: { query: string }) => {
      if (spec.query.includes('c.status = "OPEN"')) {
        return { fetchAll: async () => ({ resources: [] }) };
      }
      return { fetchAll: async () => ({ resources: [s1, s2, s3] }) };
    });
    // The middle slot's read blows up; the other two read normally.
    readSlotMock.mockImplementation(async (id: string) => {
      if (id === 's2') throw new Error('boom: cosmos read failed');
      return { s1, s3 }[id];
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await runTick(new Date('2026-09-04T11:00:00.000Z'));
    errorSpy.mockRestore();

    expect(result.completed).toBe(2); // s1 and s3
    expect(result.cancelled).toBe(0);
    expect(result.slotErrors).toBe(1); // s2
    expect(writeSlotMock).toHaveBeenCalledTimes(2);
    expect(dispatchOutboxMock).toHaveBeenCalledTimes(1);
  });
});
