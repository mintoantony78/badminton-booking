import { describe, it, expect, vi, beforeEach } from 'vitest';

const { queryMock, playersQueryMock } = vi.hoisted(() => ({
  queryMock: vi.fn(), playersQueryMock: vi.fn(),
}));
const { requireApprovedMock, requireAdminMock } = vi.hoisted(() => ({
  requireApprovedMock: vi.fn(), requireAdminMock: vi.fn(),
}));
vi.mock('../../src/infra/auth.js', () => ({
  requireApproved: requireApprovedMock,
  requireAdmin: requireAdminMock,
}));

import {
  myHistory, clubHistory, parseRange, parsePage, pageOf, MAX_RANGE_DAYS, PAGE_SIZE,
} from '../../src/routes/history.js';
import type { BookingEntry, PlayerDoc, SlotDoc } from '../../src/domain/types.js';
import type { HttpRequest } from '../../src/infra/http.js';

const req = (query = '') =>
  ({ url: `http://localhost/api/history${query}` }) as unknown as HttpRequest;

function booking(playerId: string, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId, bookedAt: '2026-08-01T10:00:00.000Z', status: 'CONFIRMED',
    court: null, pinned: false, withdrawnAt: null, removedBy: null, ...over,
  };
}

function player(id: string, name: string): PlayerDoc {
  return {
    id, email: `${id}@example.com`, name, rank: 10, categoryId: 'cat',
    status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z',
  };
}

const past: SlotDoc = {
  id: 's-past', venueId: 'venue-a', venueName: 'Riverside Sports Hall',
  startsAt: '2026-08-12T18:00:00.000Z', endsAt: '2026-08-12T20:00:00.000Z',
  courtCount: 2, maxPerCourt: 4, minPerCourt: 4,
  status: 'COMPLETED', allocatedAt: '2026-08-10T00:00:00.000Z', courtsReleased: 0,
  bookings: [
    booking('bo', { court: 2 }),
    booking('cleo', { status: 'WAITLISTED', bookedAt: '2026-08-02T10:00:00.000Z' }),
    // Withdraw, then re-book: two entries for one player on one slot. Entries
    // are addressed by index, so this is legitimate state, and history must
    // show both.
    booking('dev', { status: 'WITHDRAWN', withdrawnAt: '2026-08-05T00:00:00.000Z' }),
    booking('dev', { court: 1, bookedAt: '2026-08-06T10:00:00.000Z' }),
  ],
};

// A second, earlier slot. Its startsAt differs from `past`'s so that any
// test asserting row order actually exercises the primary sort key
// (startsAt descending) rather than only ever tying on it — with a single
// slot fixture, that key always evaluates to 0 and a reversed or deleted
// comparator term would go unnoticed. It carries a booking for 'dev' (so
// myHistory's own-entries test spans both slots) and one for 'amy', whose
// name sorts alphabetically before every player on `past` (so
// clubHistory's playerName tiebreak cannot be confused with the primary
// startsAt key).
const older: SlotDoc = {
  id: 's-older', venueId: 'venue-b', venueName: 'Oakwood Leisure Centre',
  startsAt: '2026-08-05T18:00:00.000Z', endsAt: '2026-08-05T20:00:00.000Z',
  courtCount: 2, maxPerCourt: 4, minPerCourt: 4,
  status: 'COMPLETED', allocatedAt: '2026-08-03T00:00:00.000Z', courtsReleased: 0,
  bookings: [
    booking('amy', { court: 4, bookedAt: '2026-07-20T09:00:00.000Z' }),
    booking('dev', { court: 3, bookedAt: '2026-07-21T09:00:00.000Z' }),
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  // Cosmos's own query orders by startsAt DESC, so the mock returns the
  // newer slot first — the JS comparator must independently hold that
  // order, not merely agree with whatever order the mock happens to return.
  queryMock.mockReturnValue({ fetchAll: async () => ({ resources: [past, older] }) });
  playersQueryMock.mockReturnValue({
    fetchAll: async () => ({
      resources: [player('bo', 'Bo'), player('dev', 'Dev'), player('cleo', 'Cleo'), player('amy', 'Amy')],
    }),
  });
  requireApprovedMock.mockResolvedValue({ player: player('dev', 'Dev') });
  requireAdminMock.mockResolvedValue({ player: { ...player('ada', 'Ada'), isAdmin: true } });
});

describe('parseRange', () => {
  const fallback = { from: '2025-01-01', to: '2025-12-31' };

  it('uses the fallback only when both bounds are absent', () => {
    expect(parseRange(null, null, fallback)).toEqual({ range: fallback });
  });

  it('requires both bounds once either is supplied', () => {
    expect(parseRange('2026-01-01', null, fallback)).toEqual({ error: 'from and to are required' });
  });

  it('rejects a missing range where there is no fallback', () => {
    expect(parseRange(null, null, null)).toEqual({ error: 'from and to are required' });
  });

  it('rejects a malformed date', () => {
    expect(parseRange('01/01/2026', '2026-01-02', null))
      .toEqual({ error: 'from and to must be YYYY-MM-DD dates' });
  });

  it('rejects a date that looks right but does not exist', () => {
    expect(parseRange('2026-02-30', '2026-03-01', null))
      .toEqual({ error: 'from and to must be YYYY-MM-DD dates' });
  });

  it('rejects a reversed range', () => {
    expect(parseRange('2026-03-01', '2026-02-01', null))
      .toEqual({ error: 'from must not be after to' });
  });

  it('accepts a range of exactly the cap, counted inclusively', () => {
    expect(parseRange('2025-09-05', '2026-09-05', null))
      .toEqual({ range: { from: '2025-09-05', to: '2026-09-05' } });
  });

  it('rejects a range one day over the cap', () => {
    expect(parseRange('2025-09-04', '2026-09-05', null))
      .toEqual({ error: `range must not exceed ${MAX_RANGE_DAYS} days` });
  });

  it('takes the cap as a parameter, and can lift it altogether', () => {
    expect(parseRange('2020-01-01', '2026-09-05', null, Number.POSITIVE_INFINITY))
      .toEqual({ range: { from: '2020-01-01', to: '2026-09-05' } });
    expect(parseRange('2026-01-01', '2026-01-11', null, 10))
      .toEqual({ error: 'range must not exceed 10 days' });
  });
});

describe('parsePage', () => {
  it('defaults to the first page when none is asked for', () => {
    expect(parsePage(null)).toEqual({ page: 1 });
  });

  it('accepts a page number', () => {
    expect(parsePage('7')).toEqual({ page: 7 });
  });

  it.each(['0', '-1', '1.5', 'two', '', ' 2'])('rejects %o', (raw) => {
    expect(parsePage(raw)).toEqual({ error: 'page must be a whole number, 1 or greater' });
  });
});

describe('pageOf', () => {
  const rows = Array.from({ length: 60 }, (_, i) => i);

  it('serves one page, and reports how many there are in all', () => {
    const first = pageOf(rows, 1);
    expect(first).toMatchObject({ page: 1, pageCount: 3, total: 60 });
    expect(first.rows).toHaveLength(PAGE_SIZE);
    expect(first.rows[0]).toBe(0);
  });

  it('continues the list on the next page, with no overlap and no gap', () => {
    expect(pageOf(rows, 2).rows[0]).toBe(PAGE_SIZE);
  });

  it('serves a short last page', () => {
    expect(pageOf(rows, 3).rows).toHaveLength(60 - 2 * PAGE_SIZE);
  });

  it('clamps a page past the end onto the last one that exists', () => {
    expect(pageOf(rows, 99)).toMatchObject({ page: 3, pageCount: 3 });
  });

  it('treats an empty list as one empty page rather than none', () => {
    expect(pageOf([], 1)).toEqual({ rows: [], page: 1, pageCount: 1, total: 0 });
  });
});
