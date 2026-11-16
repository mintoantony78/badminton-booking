import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HttpRequest } from '@azure/functions';
import type { PlayerDoc, RatePeriod } from '../../src/domain/types.js';
import type { PeriodsResult } from '../../src/domain/billing.js';

const { requireAdminMock } = vi.hoisted(() => ({ requireAdminMock: vi.fn() }));
vi.mock('../../src/infra/auth.js', () => ({ requireAdmin: requireAdminMock, requirePlayer: vi.fn() }));

const { FakeConflictExhausted } = vi.hoisted(() => ({ FakeConflictExhausted: class extends Error {} }));
vi.mock('../../src/infra/cosmos.js', () => ({ ConflictExhausted: FakeConflictExhausted, containers: {} }));

const { loadPeriodsMock, changePeriodsMock } = vi.hoisted(() => ({
  loadPeriodsMock: vi.fn(), changePeriodsMock: vi.fn(),
}));
vi.mock('../../src/services/billingService.js', () => ({
  loadPeriods: loadPeriodsMock, changePeriods: changePeriodsMock,
  loadBillableSlots: vi.fn(), loadLines: vi.fn(), hasAccountLines: vi.fn(),
}));
vi.mock('../../src/services/slotService.js', () => ({ loadPlayers: vi.fn() }));

import { deleteRate, listRates, saveRate } from '../../src/routes/billing.js';

const admin: PlayerDoc = {
  id: 'p_admin', email: 'admin@example.com', name: 'Ada', rank: 6, categoryId: 'cat',
  status: 'APPROVED', isAdmin: true, createdAt: '2026-01-01T00:00:00.000Z',
};
const autumn: RatePeriod = { id: 'rate_a', from: '2026-09-01', to: '2026-12-31', pencePerHour: 500, note: '' };
const spring: RatePeriod = { id: 'rate_b', from: '2027-01-01', to: null, pencePerHour: 600, note: '' };

const request = (body?: unknown, id?: string): HttpRequest =>
  ({ params: id ? { id } : {}, json: async () => body }) as unknown as HttpRequest;

beforeEach(() => {
  vi.resetAllMocks();
  requireAdminMock.mockResolvedValue({ player: admin });
  // Run the route's own rule against a stored list, as changePeriods does.
  changePeriodsMock.mockImplementation(async (change: (p: RatePeriod[]) => PeriodsResult) => change([autumn]));
});

describe('listRates', () => {
  it('lists the periods oldest first', async () => {
    loadPeriodsMock.mockResolvedValue([spring, autumn]);
    const res = await listRates(request());
    expect(res.jsonBody).toEqual({ periods: [autumn, spring] });
  });
});

describe('saveRate', () => {
  it('adds a period under a server-chosen rate_ id, as the signed-in admin', async () => {
    const res = await saveRate(request({ from: '2027-01-01', to: null, pencePerHour: 600, note: 'Spring' }));

    expect(res.status).toBe(200);
    const { periods } = res.jsonBody as { periods: RatePeriod[] };
    expect(periods[1]).toMatchObject({ from: '2027-01-01', pencePerHour: 600, note: 'Spring' });
    expect(periods[1]!.id).toMatch(/^rate_[0-9a-f-]{36}$/);
    expect(changePeriodsMock).toHaveBeenCalledWith(expect.any(Function), 'p_admin');
  });

  it('refuses an overlap with 400 and the rules’ wording', async () => {
    const res = await saveRate(request({ from: '2026-12-01', to: null, pencePerHour: 600 }));
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'that period overlaps 1 Sept 2026 – 31 Dec 2026' });
  });

  it('answers 404 for an edit to a period that is not there', async () => {
    const res = await saveRate(request({ id: 'rate_gone', from: '2027-01-01', to: null, pencePerHour: 600 }));
    expect(res.status).toBe(404);
  });

  it('answers 409 in its own words when the rates keep changing underneath it', async () => {
    changePeriodsMock.mockRejectedValue(new FakeConflictExhausted());
    const res = await saveRate(request({ from: '2027-01-01', to: null, pencePerHour: 600 }));
    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({ error: 'someone else just changed the rates — please try again' });
  });

  it('passes a refusal from the admin guard straight back', async () => {
    requireAdminMock.mockResolvedValue({ response: { status: 403, jsonBody: { error: 'admin only' } } });
    expect((await saveRate(request({}))).status).toBe(403);
    expect(changePeriodsMock).not.toHaveBeenCalled();
  });
});

describe('deleteRate', () => {
  it('removes the period', async () => {
    const res = await deleteRate(request(undefined, 'rate_a'));
    expect(res.jsonBody).toEqual({ periods: [] });
  });

  it('answers 404 for a period that is not there', async () => {
    expect((await deleteRate(request(undefined, 'rate_gone'))).status).toBe(404);
  });
});
