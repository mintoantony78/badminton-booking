import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HttpRequest } from '@azure/functions';
import type { AccountLine, BookingEntry, PlayerDoc, RatePeriod, SlotDoc } from '../../src/domain/types.js';

const { requireAdminMock, requirePlayerMock } = vi.hoisted(() => ({
  requireAdminMock: vi.fn(), requirePlayerMock: vi.fn(),
}));
vi.mock('../../src/infra/auth.js', () => ({ requireAdmin: requireAdminMock, requirePlayer: requirePlayerMock }));

const { FakeConflictExhausted } = vi.hoisted(() => ({ FakeConflictExhausted: class extends Error {} }));
vi.mock('../../src/infra/cosmos.js', () => ({ ConflictExhausted: FakeConflictExhausted, containers: {} }));

const { loadPeriodsMock, loadBillableSlotsMock, loadLinesMock, allPlayerIdsMock } = vi.hoisted(() => ({
  loadPeriodsMock: vi.fn(), loadBillableSlotsMock: vi.fn(), loadLinesMock: vi.fn(), allPlayerIdsMock: vi.fn(),
}));
vi.mock('../../src/services/billingService.js', () => ({
  loadPeriods: loadPeriodsMock, loadBillableSlots: loadBillableSlotsMock, loadLines: loadLinesMock,
  allPlayerIds: allPlayerIdsMock, changePeriods: vi.fn(), createLine: vi.fn(), updateLine: vi.fn(),
  removeLine: vi.fn(), hasAccountLines: vi.fn(),
}));

const { loadPlayersMock } = vi.hoisted(() => ({ loadPlayersMock: vi.fn() }));
vi.mock('../../src/services/slotService.js', () => ({ loadPlayers: loadPlayersMock }));

import { listAccounts, myAccount, playerStatement } from '../../src/routes/billing.js';

function player(id: string, over: Partial<PlayerDoc> = {}): PlayerDoc {
  return {
    id, email: `${id}@example.com`, name: id, rank: 10, categoryId: 'cat',
    status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z', ...over,
  };
}

function booking(playerId: string): BookingEntry {
  return {
    playerId, bookedAt: '2026-08-01T10:00:00.000Z', status: 'CONFIRMED',
    court: 1, pinned: false, withdrawnAt: null, removedBy: null,
  };
}

// Finished long before any run of this suite: the routes use the real clock.
const played: SlotDoc = {
  id: 's1', venueId: 'v', venueName: 'Hall',
  startsAt: '2026-09-05T17:00:00.000Z', endsAt: '2026-09-05T19:00:00.000Z',
  courtCount: 1, maxPerCourt: 5, minPerCourt: 4, status: 'COMPLETED',
  allocatedAt: null, courtsReleased: 0, bookings: [booking('p_bo'), booking('p_cy')],
};
const rate: RatePeriod = { id: 'rate_a', from: '2026-09-01', to: null, pencePerHour: 500, note: '' };

function line(over: Partial<AccountLine>): AccountLine {
  return {
    id: 'line_1', playerId: 'p_bo', kind: 'PAYMENT', date: '2026-09-06', amountPence: 400,
    label: null, method: 'CASH', note: '', batchId: null,
    createdBy: 'p_admin', createdAt: '2026-09-06T10:00:00.000Z', updatedBy: null, updatedAt: null, ...over,
  };
}

const get = (query = '', params: Record<string, string> = {}): HttpRequest =>
  ({ url: `http://localhost/api/x${query}`, params }) as unknown as HttpRequest;

beforeEach(() => {
  vi.resetAllMocks();
  requireAdminMock.mockResolvedValue({ player: player('p_admin', { isAdmin: true }) });
  loadPeriodsMock.mockResolvedValue([rate]);
  loadBillableSlotsMock.mockResolvedValue([played]);
  loadLinesMock.mockResolvedValue([line({})]);
  allPlayerIdsMock.mockResolvedValue(['p_bo', 'p_cy', 'p_di']);
  loadPlayersMock.mockImplementation(async (ids: string[]) =>
    new Map(ids.filter((id) => id !== 'p_ghost').map((id) => [id, player(id)])));
});

describe('listAccounts', () => {
  it('sums every member from one pass over the slots and every line', async () => {
    const res = await listAccounts(get());
    const body = res.jsonBody as { billingStart: string; accounts: Array<{ playerId: string; balancePence: number; hours: number }> };

    expect(body.billingStart).toBe('2026-09-01');
    expect(body.accounts.map((a) => [a.playerId, a.hours, a.balancePence]))
      .toEqual([['p_bo', 2, 600], ['p_cy', 2, 1000], ['p_di', 0, 0]]);
    expect(loadBillableSlotsMock).toHaveBeenCalledWith('2026-09-01', expect.any(Date));
  });

  it('reads no slots before any rate exists, and still counts the lines', async () => {
    loadPeriodsMock.mockResolvedValue([]);
    const body = (await listAccounts(get())).jsonBody as { billingStart: null; accounts: Array<{ playerId: string; hours: number; balancePence: number }> };

    expect(body.billingStart).toBeNull();
    expect(loadBillableSlotsMock).not.toHaveBeenCalled();
    expect(body.accounts[0]).toMatchObject({ playerId: 'p_bo', hours: 0, balancePence: -400 });
  });
});

describe('myAccount', () => {
  it('answers a deactivated member, with only their own sessions and lines', async () => {
    requirePlayerMock.mockResolvedValue({ player: player('p_bo', { status: 'DEACTIVATED' }) });

    const res = await myAccount(get());
    const body = res.jsonBody as { balancePence: number; lines: Array<{ type: string }>; total: number };

    expect(res.status).toBe(200);
    expect(loadBillableSlotsMock).toHaveBeenCalledWith('2026-09-01', expect.any(Date), 'p_bo');
    expect(loadLinesMock).toHaveBeenCalledWith('p_bo');
    // p_cy also played s1; only p_bo's session is on p_bo's statement.
    expect(body.lines.map((l) => l.type)).toEqual(['PAYMENT', 'SESSION']);
    expect(body.balancePence).toBe(600);
  });

  it('narrows the lines to a range, with range subtotals, and never the balance', async () => {
    requirePlayerMock.mockResolvedValue({ player: player('p_bo') });

    const body = (await myAccount(get('?from=2026-09-06&to=2026-09-30'))).jsonBody as {
      balancePence: number; range: { paymentPence: number; sessionPence: number }; lines: Array<{ type: string }>;
    };

    expect(body.lines.map((l) => l.type)).toEqual(['PAYMENT']);
    expect(body.range).toMatchObject({ paymentPence: 400, sessionPence: 0 });
    expect(body.balancePence).toBe(600);
  });

  it('accepts a range longer than 366 days, and refuses one bound on its own', async () => {
    requirePlayerMock.mockResolvedValue({ player: player('p_bo') });
    expect((await myAccount(get('?from=2020-01-01&to=2026-12-31'))).status).toBe(200);
    expect((await myAccount(get('?from=2026-09-01'))).status).toBe(400);
  });

  it('pages 25 lines at a time', async () => {
    requirePlayerMock.mockResolvedValue({ player: player('p_bo') });
    loadLinesMock.mockResolvedValue(Array.from({ length: 29 }, (_, i) => line({ id: `line_${String(i).padStart(2, '0')}` })));

    const body = (await myAccount(get('?page=2'))).jsonBody as { page: number; pageCount: number; pageSize: number; total: number; lines: unknown[] };

    expect(body).toMatchObject({ page: 2, pageCount: 2, pageSize: 25, total: 30 });
    expect(body.lines).toHaveLength(5);
  });

  it('passes the sign-in guard’s refusal straight back', async () => {
    requirePlayerMock.mockResolvedValue({ response: { status: 401, jsonBody: { error: 'sign in to continue' } } });
    expect((await myAccount(get())).status).toBe(401);
  });
});

describe('playerStatement', () => {
  it('gives an admin any member’s statement', async () => {
    const res = await playerStatement(get('', { playerId: 'p_cy' }));
    expect(res.status).toBe(200);
    expect(loadLinesMock).toHaveBeenCalledWith('p_cy');
  });

  it('answers 404 for a member who does not exist', async () => {
    expect((await playerStatement(get('', { playerId: 'p_ghost' }))).status).toBe(404);
  });

  it('passes a refusal from the admin guard straight back', async () => {
    requireAdminMock.mockResolvedValue({ response: { status: 403, jsonBody: { error: 'admin only' } } });
    expect((await playerStatement(get('', { playerId: 'p_cy' }))).status).toBe(403);
  });
});
