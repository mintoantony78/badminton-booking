import { describe, it, expect, vi, beforeEach } from 'vitest';

const { queryMock, playersQueryMock } = vi.hoisted(() => ({
  queryMock: vi.fn(), playersQueryMock: vi.fn(),
}));
vi.mock('../../src/infra/cosmos.js', () => ({
  containers: {
    slots: { items: { query: queryMock } },
    players: { items: { query: playersQueryMock } },
  },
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
import type { SqlQuerySpec } from '@azure/cosmos';
import type { BookingEntry, PlayerDoc, SlotDoc } from '../../src/domain/types.js';
import type { HttpRequest } from '@azure/functions';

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

describe('myHistory', () => {
  it('returns only the caller’s own entries, across both slots, newest slot first and oldest booking first within a slot', async () => {
    const res = await myHistory(req('?from=2026-08-01&to=2026-08-31'));
    expect(res.status).toBe(200);
    const body = res.jsonBody as { from: string; to: string; rows: unknown[] };
    expect(body.rows).toEqual([
      {
        slotId: 's-past', startsAt: '2026-08-12T18:00:00.000Z', endsAt: '2026-08-12T20:00:00.000Z',
        venueName: 'Riverside Sports Hall', bookedAt: '2026-08-01T10:00:00.000Z',
        outcome: 'WITHDREW', court: null,
      },
      {
        slotId: 's-past', startsAt: '2026-08-12T18:00:00.000Z', endsAt: '2026-08-12T20:00:00.000Z',
        venueName: 'Riverside Sports Hall', bookedAt: '2026-08-06T10:00:00.000Z',
        outcome: 'PLAYED', court: 1,
      },
      // From the earlier slot: proves the newer slot's rows sort ahead of
      // the older slot's on startsAt, rather than the two merely agreeing
      // with the mock's input order.
      {
        slotId: 's-older', startsAt: '2026-08-05T18:00:00.000Z', endsAt: '2026-08-05T20:00:00.000Z',
        venueName: 'Oakwood Leisure Centre', bookedAt: '2026-07-21T09:00:00.000Z',
        outcome: 'PLAYED', court: 3,
      },
    ]);

    // Pin the query itself, not just its result: deleting the endsAt
    // predicate would turn this into "all slots in range, including future
    // ones" and every existing test would still pass, since the seeded demo
    // data has no future slot inside the default ranges either.
    const spec = queryMock.mock.calls[0]?.[0] as SqlQuerySpec;
    expect(spec.query).toContain('c.endsAt < @now');
    expect(spec.query).toContain('ORDER BY c.startsAt DESC');
    expect(spec.parameters).toContainEqual({ name: '@from', value: '2026-08-01T00:00:00.000Z' });
    // Inclusive end boundary: the part most likely to regress silently.
    expect(spec.parameters).toContainEqual({ name: '@to', value: '2026-08-31T23:59:59.999Z' });
  });

  it('echoes the range it used', async () => {
    const res = await myHistory(req('?from=2026-08-01&to=2026-08-31'));
    expect(res.jsonBody).toMatchObject({ from: '2026-08-01', to: '2026-08-31' });
  });

  it('defaults to a range when none is given, rather than failing', async () => {
    const res = await myHistory(req());
    expect(res.status).toBe(200);
  });

  it('rejects a bad range with the message from the design', async () => {
    const res = await myHistory(req('?from=2026-03-01&to=2026-02-01'));
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'from must not be after to' });
  });

  it('refuses a caller the approved guard rejects', async () => {
    requireApprovedMock.mockResolvedValue({ response: { status: 403, jsonBody: { error: 'nope' } } });
    const res = await myHistory(req('?from=2026-08-01&to=2026-08-31'));
    expect(res.status).toBe(403);
    expect(queryMock).not.toHaveBeenCalled();
  });
});

describe('clubHistory', () => {
  it('names every player and drops the court on non-played rows, newer slot first', async () => {
    const res = await clubHistory(req('?from=2026-08-01&to=2026-08-31'));
    expect(res.status).toBe(200);
    const { rows } = res.jsonBody as { rows: Array<Record<string, unknown>> };
    expect(rows).toHaveLength(6);
    expect(rows.map((r) => [r.playerName, r.outcome, r.court])).toEqual([
      ['Bo', 'PLAYED', 2],
      ['Cleo', 'NOT_PROMOTED', null],
      ['Dev', 'WITHDREW', null],
      ['Dev', 'PLAYED', 1],
      // From the earlier slot: proves rows from the newer slot ('past')
      // sort ahead of rows from the older slot on startsAt, and that Amy's
      // alphabetically-earlier name does not pull her row ahead of it.
      ['Amy', 'PLAYED', 4],
      ['Dev', 'PLAYED', 3],
    ]);
  });

  it('filters to one player when asked', async () => {
    const res = await clubHistory(req('?from=2026-08-01&to=2026-08-31&playerId=bo'));
    const { rows } = res.jsonBody as { rows: Array<Record<string, unknown>> };
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ playerId: 'bo', playerName: 'Bo' });
  });

  it('requires a range, unlike the player route', async () => {
    const res = await clubHistory(req());
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'from and to are required' });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('refuses a non-admin without reading any slot', async () => {
    requireAdminMock.mockResolvedValue({ response: { status: 403, jsonBody: { error: 'admins only' } } });
    const res = await clubHistory(req('?from=2026-08-01&to=2026-08-31'));
    expect(res.status).toBe(403);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('falls back to the player id when a player document has gone', async () => {
    playersQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
    const res = await clubHistory(req('?from=2026-08-01&to=2026-08-31&playerId=bo'));
    const { rows } = res.jsonBody as { rows: Array<Record<string, unknown>> };
    expect(rows[0]).toMatchObject({ playerName: 'bo' });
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

describe('myHistory paging', () => {
  // Sixty past slots, one booking each and all the caller's, an hour apart and
  // newest first — the order the Cosmos query's ORDER BY returns them in. The
  // venue name is unique per slot, so it identifies which page a row came from.
  const many: SlotDoc[] = Array.from({ length: 60 }, (_, i) => {
    const startsAt = new Date(Date.parse('2026-08-30T18:00:00.000Z') - i * 3_600_000);
    return {
      ...older,
      id: `s-${i}`,
      venueName: `Hall ${i}`,
      startsAt: startsAt.toISOString(),
      endsAt: new Date(startsAt.getTime() + 2 * 3_600_000).toISOString(),
      bookings: [booking('dev', { court: 1 })],
    };
  });

  interface PagedBody {
    rows: Array<{ venueName: string }>;
    page: number;
    pageCount: number;
    pageSize: number;
    total: number;
  }

  const fetchPage = async (query: string): Promise<PagedBody> => {
    queryMock.mockReturnValue({ fetchAll: async () => ({ resources: many }) });
    const res = await myHistory(req(query));
    expect(res.status).toBe(200);
    return res.jsonBody as PagedBody;
  };

  it('never sends more than one page of rows, and reports the whole count', async () => {
    const body = await fetchPage('?from=2026-08-01&to=2026-08-31');
    expect(body.rows).toHaveLength(PAGE_SIZE);
    expect(body).toMatchObject({ page: 1, pageCount: 3, pageSize: PAGE_SIZE, total: 60 });
  });

  it('continues on page 2 where page 1 stopped', async () => {
    const first = await fetchPage('?from=2026-08-01&to=2026-08-31');
    const second = await fetchPage('?from=2026-08-01&to=2026-08-31&page=2');
    expect(second.page).toBe(2);
    expect(second.rows).toHaveLength(PAGE_SIZE);
    const seen = new Set(first.rows.map((r) => r.venueName));
    expect(second.rows.filter((r) => seen.has(r.venueName))).toEqual([]);
    // No gap either: page 2 opens on the row straight after page 1's last.
    expect(second.rows[0]?.venueName).toBe(`Hall ${PAGE_SIZE}`);
  });

  it('clamps a page past the end and echoes the page it served', async () => {
    const body = await fetchPage('?from=2026-08-01&to=2026-08-31&page=9');
    expect(body).toMatchObject({ page: 3, pageCount: 3 });
    expect(body.rows).toHaveLength(60 - 2 * PAGE_SIZE);
  });

  it('rejects a malformed page without reading any slot', async () => {
    const res = await myHistory(req('?from=2026-08-01&to=2026-08-31&page=0'));
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'page must be a whole number, 1 or greater' });
    expect(queryMock).not.toHaveBeenCalled();
  });
});
