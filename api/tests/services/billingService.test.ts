import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RatesDoc } from '../../src/domain/types.js';

const { readItemMock, replaceMock, settingsCreateMock, slotsQueryMock, linesQueryMock } = vi.hoisted(() => ({
  readItemMock: vi.fn(), replaceMock: vi.fn(), settingsCreateMock: vi.fn(),
  slotsQueryMock: vi.fn(), linesQueryMock: vi.fn(),
}));

// withEtagRetry is the real one: it only calls the closures it is given.
vi.mock('../../src/infra/cosmos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/infra/cosmos.js')>();
  return {
    withEtagRetry: actual.withEtagRetry,
    ConflictExhausted: actual.ConflictExhausted,
    readItem: readItemMock,
    replaceWithEtag: replaceMock,
    containers: {
      settings: { items: { create: settingsCreateMock } },
      slots: { items: { query: slotsQueryMock } },
      accountLines: { items: { query: linesQueryMock } },
    },
  };
});

import { changePeriods, hasAccountLines, loadBillableSlots, loadLines, loadPeriods } from '../../src/services/billingService.js';

const stored: RatesDoc = { id: 'rates', periods: [], updatedBy: null, updatedAt: null, _etag: 'e1' };
const period = { id: 'rate_a', from: '2026-09-01', to: null, pencePerHour: 500, note: '' };
const NOW = new Date('2026-09-11T10:00:00.000Z');

beforeEach(() => {
  vi.resetAllMocks();
  replaceMock.mockResolvedValue(undefined);
  settingsCreateMock.mockResolvedValue({});
  slotsQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
  linesQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
});

describe('loadPeriods', () => {
  it('reads the periods, and treats a missing document as none', async () => {
    readItemMock.mockResolvedValueOnce(null);
    expect(await loadPeriods()).toEqual([]);
    readItemMock.mockResolvedValueOnce({ ...stored, periods: [period] });
    expect(await loadPeriods()).toEqual([period]);
  });
});

describe('changePeriods', () => {
  it('creates the empty document the first time, then writes the change under its etag', async () => {
    readItemMock.mockResolvedValueOnce(null).mockResolvedValue(stored);

    const result = await changePeriods(() => ({ periods: [period] }), 'p_admin', NOW);

    expect(settingsCreateMock).toHaveBeenCalledWith({ id: 'rates', periods: [], updatedBy: null, updatedAt: null });
    expect(replaceMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ periods: [period], updatedBy: 'p_admin', updatedAt: NOW.toISOString() }),
      'rates',
      'e1',
    );
    expect(result).toEqual({ periods: [period] });
  });

  it('passes the rules’ refusal back, not-found included, and writes nothing', async () => {
    readItemMock.mockResolvedValue(stored);

    const result = await changePeriods(() => ({ error: 'rate period not found', notFound: true }), 'p_admin', NOW);

    expect(result).toEqual({ error: 'rate period not found', notFound: true });
    expect(replaceMock).not.toHaveBeenCalled();
    expect(settingsCreateMock).not.toHaveBeenCalled();
  });
});

describe('loadBillableSlots', () => {
  it('reads finished slots from London midnight on the billing start, optionally for one player', async () => {
    await loadBillableSlots('2026-09-01', NOW, 'p_bo');

    const spec = slotsQueryMock.mock.calls[0]![0] as { query: string; parameters: Array<{ name: string; value: string }> };
    expect(spec.query).toContain('c.startsAt >= @from AND c.endsAt < @now');
    expect(spec.query).toContain('EXISTS (SELECT VALUE b FROM b IN c.bookings WHERE b.playerId = @id)');
    expect(spec.parameters).toEqual([
      { name: '@from', value: '2026-08-31T23:00:00.000Z' }, // midnight BST
      { name: '@now', value: NOW.toISOString() },
      { name: '@id', value: 'p_bo' },
    ]);
  });
});

describe('loadLines and hasAccountLines', () => {
  it('reads one player’s lines inside their partition', async () => {
    await loadLines('p_bo');
    expect(linesQueryMock).toHaveBeenCalledWith(
      { query: 'SELECT * FROM c WHERE c.playerId = @id', parameters: [{ name: '@id', value: 'p_bo' }] },
      { partitionKey: 'p_bo' },
    );
  });

  it('says whether a player has any line at all', async () => {
    linesQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [{ id: 'l1' }] }) });
    expect(await hasAccountLines('p_bo')).toBe(true);
    linesQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
    expect(await hasAccountLines('p_bo')).toBe(false);
  });
});
