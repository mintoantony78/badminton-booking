import { describe, it, expect, vi, beforeEach } from 'vitest';
import { reconcile, applyWithdrawal } from '../../src/domain/booking.js';
import type { BookingEntry, PlayerDoc, SlotDoc } from '../../src/domain/types.js';

const { readSlotMock, writeSlotMock, playersQuery, queueEmailMock } = vi.hoisted(() => ({
  readSlotMock: vi.fn(),
  writeSlotMock: vi.fn(),
  playersQuery: vi.fn(),
  queueEmailMock: vi.fn(),
}));

vi.mock('../../src/infra/cosmos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/infra/cosmos.js')>();
  return {
    ...actual,
    readSlot: readSlotMock,
    writeSlot: writeSlotMock,
    containers: { players: { items: { query: playersQuery } } },
  };
});
vi.mock('../../src/infra/email.js', () => ({ queueEmail: queueEmailMock, sendNow: vi.fn() }));

import { bookSlot, effectsFor, mutateSlot } from '../../src/services/slotService.js';

const NOW = new Date('2026-09-07T10:00:00.000Z');
const AFTER_CUTOFF = new Date('2026-09-08T10:00:00.000Z');

const NAMES = ['asha', 'cy', 'eve', 'gus', 'ivy', 'jo', 'hal', 'fay', 'di', 'ben', 'kip', 'lu'];
const RANKS: Record<string, number> = {
  asha: 2, cy: 3, eve: 10, gus: 12, ivy: 15,
  jo: 60, hal: 65, fay: 70, di: 75, ben: 80, kip: 5, lu: 72,
};

const players = new Map<string, PlayerDoc>(NAMES.map((id) => [id, {
  id, email: `${id}@example.com`, name: id.toUpperCase(), rank: RANKS[id]!,
  categoryId: 'cat', status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z',
}]));
const rankOf = (id: string): number => RANKS[id] ?? 100;

function booking(playerId: string, minute: number, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId, bookedAt: `2026-09-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
    status: 'CONFIRMED', court: null, pinned: false, withdrawnAt: null, removedBy: null, ...over,
  };
}

function slot(bookings: BookingEntry[], over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 's1', venueId: 'venue-a', venueName: 'Venue A',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
    status: 'OPEN', allocatedAt: null, courtsReleased: 0, bookings, ...over,
  };
}

const TEN = NAMES.slice(0, 10);

describe('bookSlot — added by an admin', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    playersQuery.mockImplementation((spec: { query: string; parameters?: { name: string; value: unknown }[] }) => {
      if (spec.query.includes('ARRAY_CONTAINS')) {
        const ids = (spec.parameters?.find((p) => p.name === '@ids')?.value as string[] | undefined) ?? [];
        return { fetchAll: async () => ({ resources: ids.map((id) => players.get(id)).filter((p): p is PlayerDoc => p !== undefined) }) };
      }
      // adminEmails' query — no admins needed for these tests.
      return { fetchAll: async () => ({ resources: [] }) };
    });
    writeSlotMock.mockResolvedValue(undefined);
  });

  it('books a player past the cutoff, and tells them an admin did it without promising a cutoff email', async () => {
    readSlotMock.mockResolvedValue({ ...slot([booking('asha', 0)]), _etag: 'etag-1' });

    const result = await bookSlot('s1', players.get('cy')!, AFTER_CUTOFF, { byAdmin: true });

    expect(result).toEqual({ status: 'CONFIRMED', position: null });
    expect(queueEmailMock).toHaveBeenCalledWith('cy@example.com', 'BOOKING_ACK',
      expect.objectContaining({ status: 'CONFIRMED', byAdmin: true, bookingsClosed: true }));
  });

  it("leaves a member's own booking email saying nothing about an admin", async () => {
    readSlotMock.mockResolvedValue({ ...slot([]), _etag: 'etag-1' });

    await bookSlot('s1', players.get('cy')!, NOW);

    const ack = queueEmailMock.mock.calls.find((call) => call[1] === 'BOOKING_ACK');
    expect(ack).toBeDefined();
    expect(ack![2]).not.toHaveProperty('byAdmin');
  });
});

describe('effectsFor', () => {
  it('emails every confirmed player their court when a slot is allocated', () => {
    const before = slot(TEN.map((id, i) => booking(id, i)));
    // At the cutoff, which is when courts stop moving and the club is told.
    const result = reconcile(before, rankOf, AFTER_CUTOFF);
    const { emails } = effectsFor(before, result, players);

    const allocated = emails.filter((e) => e.template === 'SLOT_ALLOCATED');
    expect(allocated).toHaveLength(10);
    const asha = allocated.find((e) => e.to === 'asha@example.com')!;
    expect(asha.payload.court).toBe(1);
    // Court-mates are named, and the player is not listed among them.
    expect(asha.payload.courtMates).toEqual(expect.arrayContaining([expect.stringContaining('CY')]));
    expect(JSON.stringify(asha.payload.courtMates)).not.toContain('ASHA');
  });

  it('says nothing at all about a provisional arrangement', () => {
    // The same ten players, grouped before the cutoff. Every one of them has
    // just been given a court — and none of them hears about it, because the
    // next booking or withdrawal can regroup them all over again.
    const before = slot(TEN.map((id, i) => booking(id, i)));
    const result = reconcile(before, rankOf, NOW);

    expect(result.slot.status).toBe('OPEN');
    expect(result.slot.bookings.filter((b) => b.court !== null)).toHaveLength(10);
    expect(effectsFor(before, result, players, ['admin@club.example']).emails).toEqual([]);
  });

  it('says nothing when an admin rearranges a provisional slot either', () => {
    const before = slot(
      TEN.map((id, i) => booking(id, i, { court: i % 2 === 0 ? 1 : 2 })),
    );
    const result = reconcile(before, rankOf, NOW);

    expect(result.courtChanges.length).toBeGreaterThan(0);
    expect(effectsFor(before, result, players, ['admin@club.example']).emails).toEqual([]);
  });

  it('sends nothing to a player whose court did not change', () => {
    const before = slot(
      TEN.map((id, i) => booking(id, i, { court: i < 5 ? 1 : 2 })),
      { status: 'ALLOCATED', allocatedAt: NOW.toISOString() },
    );
    const result = reconcile(before, rankOf, NOW);
    expect(effectsFor(before, result, players).emails).toEqual([]);
  });

  it('sends COURT_CHANGED only to players who moved', () => {
    // Start from a deliberately wrong arrangement so re-allocation moves people.
    const before = slot(
      TEN.map((id, i) => booking(id, i, { court: i % 2 === 0 ? 1 : 2 })),
      { status: 'ALLOCATED', allocatedAt: NOW.toISOString() },
    );
    const result = reconcile(before, rankOf, NOW);
    const changed = effectsFor(before, result, players).emails
      .filter((e) => e.template === 'COURT_CHANGED');

    expect(changed.length).toBeGreaterThan(0);
    expect(changed.length).toBeLessThan(10);
  });

  it('emails a promoted player WAITLIST_PROMOTED rather than COURT_CHANGED', () => {
    const bookings = [
      ...TEN.filter((id) => id !== 'ivy').map((id, i) => booking(id, i)),
      booking('ivy', 4, { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T10:00:00.000Z' }),
      booking('lu', 20, { status: 'WAITLISTED' }),
      booking('kip', 21, { status: 'WAITLISTED' }),
    ];
    const before = slot(bookings, { status: 'ALLOCATED' });
    const result = reconcile(before, rankOf, NOW);
    const emails = effectsFor(before, result, players).emails;

    expect(result.promoted).toEqual(['kip']);
    expect(emails.find((e) => e.to === 'kip@example.com')!.template).toBe('WAITLIST_PROMOTED');
    expect(emails.some((e) => e.to === 'lu@example.com')).toBe(false);
  });

  it('tells the admins when courts are released', () => {
    const before = slot(TEN.slice(0, 5).map((id, i) => booking(id, i)), { courtCount: 3 });
    const result = reconcile(before, rankOf, AFTER_CUTOFF);
    const released = effectsFor(before, result, players, ['admin@club.example']).emails
      .filter((e) => e.template === 'COURTS_RELEASED');

    expect(released).toHaveLength(1);
    expect(released[0]!.payload).toMatchObject({ released: 2, remaining: 1 });
  });

  it('tells the admins when a slot is under strength, and tells players nothing yet', () => {
    const before = slot(TEN.slice(0, 3).map((id, i) => booking(id, i)));
    const result = reconcile(before, rankOf, AFTER_CUTOFF);
    const emails = effectsFor(before, result, players, ['admin@club.example']).emails;

    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({ to: 'admin@club.example', template: 'SLOT_UNDER_STRENGTH' });
  });

  it('tells waitlisted players their position when the slot allocates, alongside confirmed players their court (I3)', () => {
    const bookings = [
      ...TEN.map((id, i) => booking(id, i)),
      booking('lu', 10, { status: 'WAITLISTED' }),
      booking('kip', 11, { status: 'WAITLISTED' }),
    ];
    const before = slot(bookings); // OPEN, capacity 10 (2 courts x 5) — exactly full
    const result = reconcile(before, rankOf, AFTER_CUTOFF);
    const emails = effectsFor(before, result, players).emails;

    const allocated = emails.filter((e) => e.template === 'SLOT_ALLOCATED');
    expect(allocated).toHaveLength(10);

    const waitlisted = emails.filter((e) => e.template === 'SLOT_ALLOCATED_WAITLISTED');
    expect(waitlisted).toHaveLength(2);
    expect(waitlisted.find((e) => e.to === 'lu@example.com')!.payload).toMatchObject({ position: 1 });
    expect(waitlisted.find((e) => e.to === 'kip@example.com')!.payload).toMatchObject({ position: 2 });
  });

  it('emails a waitlisted player exactly once when they also hold a second entry, dead or live (I3)', () => {
    // Two shapes in one document, because they falsify different halves of the
    // guard `!isLive(booking) || booking.status !== 'WAITLISTED'`:
    //
    //  - lu holds WITHDRAWN + WAITLISTED. This is the ordinary, reachable shape
    //    (spec 6.1: a withdrawn player may re-book) and it falsifies dropping the
    //    isLive half — but NOT the status half, because a WITHDRAWN entry is not
    //    live either, so `isLive` alone still emails lu once.
    //  - kip holds CONFIRMED + WAITLISTED. No API call produces this (applyBooking
    //    refuses a second live entry), but reconcile will read such a document if
    //    one exists in Cosmos, and it is the only shape that separates the two
    //    halves: with `isLive` alone, kip's CONFIRMED entry also passes the filter
    //    AND has a non-null waitlistPosition, so kip gets the waitlist email twice.
    const bookings = [
      ...TEN.map((id, i) => booking(id, i)),
      booking('lu', 5, { status: 'WITHDRAWN', withdrawnAt: '2026-09-01T09:00:00.000Z' }),
      booking('lu', 10, { status: 'WAITLISTED' }),
      booking('kip', 11),
      booking('kip', 12, { status: 'WAITLISTED' }),
    ];
    const before = slot(bookings);
    const result = reconcile(before, rankOf, AFTER_CUTOFF);
    const emails = effectsFor(before, result, players).emails;

    const luEmails = emails.filter((e) => e.to === 'lu@example.com');
    expect(luEmails).toHaveLength(1);
    expect(luEmails[0]!.template).toBe('SLOT_ALLOCATED_WAITLISTED');
    expect(luEmails[0]!.payload).toMatchObject({ position: 1 });

    const kipWaitlist = emails.filter(
      (e) => e.to === 'kip@example.com' && e.template === 'SLOT_ALLOCATED_WAITLISTED',
    );
    expect(kipWaitlist).toHaveLength(1);
    expect(kipWaitlist[0]!.payload).toMatchObject({ position: 2 });
  });
});

function mkPlayer(id: string, rank: number): PlayerDoc {
  return {
    id, email: `${id}@example.com`, name: id.toUpperCase(), rank,
    categoryId: 'cat', status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z',
  };
}

const REGISTRY: Record<string, PlayerDoc> = {
  p1: mkPlayer('p1', 10), p2: mkPlayer('p2', 20), p3: mkPlayer('p3', 30), p4: mkPlayer('p4', 40),
  p5: mkPlayer('p5', 50), known: mkPlayer('known', 5), late: mkPlayer('late', 41),
};

describe('mutateSlot', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    playersQuery.mockImplementation((spec: { query: string; parameters?: { name: string; value: unknown }[] }) => {
      if (spec.query.includes('ARRAY_CONTAINS')) {
        const ids = (spec.parameters?.find((p) => p.name === '@ids')?.value as string[] | undefined) ?? [];
        return { fetchAll: async () => ({ resources: ids.map((id) => REGISTRY[id]).filter((p): p is PlayerDoc => p !== undefined) }) };
      }
      // adminEmails' query — no admins needed for these tests.
      return { fetchAll: async () => ({ resources: [] }) };
    });
  });

  const baseBookings = [
    booking('p1', 0, { court: 1 }),
    booking('p2', 1, { court: 1 }),
    booking('p3', 2, { court: 1 }),
    booking('p4', 3, { court: 1 }),
    booking('p5', 4, { court: 1 }),
    booking('known', 5, { status: 'WAITLISTED' }),
  ];
  const STATE_NO_LATE: SlotDoc = {
    ...slot(baseBookings, { courtCount: 1, status: 'ALLOCATED', allocatedAt: NOW.toISOString() }),
    _etag: 'etag-1',
  };
  const STATE_WITH_LATE: SlotDoc = {
    ...slot([...baseBookings, booking('late', 6, { status: 'WAITLISTED' })],
      { courtCount: 1, status: 'ALLOCATED', allocatedAt: NOW.toISOString() }),
    _etag: 'etag-2',
  };

  it("uses each attempt's own fresh read to build rankOf, not a stale pre-loop snapshot", async () => {
    // Simulates a booking landing between the reads withEtagRetry relies on to
    // survive concurrency: attempt 1 sees no "late" player and gets a conflict;
    // the retry re-reads and now finds "late" waitlisted with a real, good rank.
    // A stale rankOf built once before the loop would still show "late" as
    // unranked (MAX_SAFE_INTEGER) and lose the promotion to "known" (rank 5)
    // instead of correctly promoting "late" (rank 41, the better fit).
    let readCall = 0;
    readSlotMock.mockImplementation(async () => {
      readCall++;
      return readCall === 1 ? STATE_NO_LATE : STATE_WITH_LATE;
    });
    let writeCall = 0;
    writeSlotMock.mockImplementation(async () => {
      writeCall++;
      if (writeCall === 1) throw Object.assign(new Error('conflict'), { code: 412 });
    });

    const result = await mutateSlot('s1', (s) => applyWithdrawal(s, 'p5', NOW), {}, NOW);

    if ('error' in result) throw new Error(`expected success, got error: ${result.error}`);
    const late = result.slot.bookings.find((b) => b.playerId === 'late');
    const known = result.slot.bookings.find((b) => b.playerId === 'known');
    expect(late?.status).toBe('CONFIRMED');
    expect(known?.status).toBe('WAITLISTED');
  });

  it('never queues an email when the transition fails', async () => {
    readSlotMock.mockResolvedValue(STATE_NO_LATE);
    writeSlotMock.mockResolvedValue(undefined);

    const result = await mutateSlot('s1', () => ({ error: 'nope' }), {}, NOW);

    expect(result).toEqual({ error: 'nope' });
    expect(writeSlotMock).not.toHaveBeenCalled();
    expect(queueEmailMock).not.toHaveBeenCalled();
  });

  it('commits the write before queuing any email', async () => {
    const order: string[] = [];
    readSlotMock.mockResolvedValue({
      ...slot([booking('p1', 0), booking('p2', 1)], { courtCount: 1, maxPerCourt: 2, minPerCourt: 1, status: 'OPEN' }),
      _etag: 'etag-1',
    });
    writeSlotMock.mockImplementation(async () => { order.push('write'); });
    queueEmailMock.mockImplementation(async () => { order.push('email'); });

    // Past the cutoff, because that is now the only reconcile that emails
    // anyone — and an email is what this test needs to order against a write.
    const result = await mutateSlot('s1', (s) => ({ slot: s }), {}, AFTER_CUTOFF);

    if ('error' in result) throw new Error(`expected success, got error: ${result.error}`);
    expect(order[0]).toBe('write');
    expect(order).toContain('email');
  });
});
