import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HttpRequest } from '@azure/functions';
import type { AccountLine, PlayerDoc } from '../../src/domain/types.js';

const { requireAdminMock } = vi.hoisted(() => ({ requireAdminMock: vi.fn() }));
vi.mock('../../src/infra/auth.js', () => ({ requireAdmin: requireAdminMock, requirePlayer: vi.fn() }));

const { FakeConflictExhausted } = vi.hoisted(() => ({ FakeConflictExhausted: class extends Error {} }));
vi.mock('../../src/infra/cosmos.js', () => ({ ConflictExhausted: FakeConflictExhausted, containers: {} }));

const { createLineMock, updateLineMock, removeLineMock } = vi.hoisted(() => ({
  createLineMock: vi.fn(), updateLineMock: vi.fn(), removeLineMock: vi.fn(),
}));
vi.mock('../../src/services/billingService.js', () => ({
  createLine: createLineMock, updateLine: updateLineMock, removeLine: removeLineMock,
  loadPeriods: vi.fn(), changePeriods: vi.fn(), loadBillableSlots: vi.fn(), loadLines: vi.fn(),
  hasAccountLines: vi.fn(), allPlayerIds: vi.fn(),
}));

const { loadPlayersMock } = vi.hoisted(() => ({ loadPlayersMock: vi.fn() }));
vi.mock('../../src/services/slotService.js', () => ({ loadPlayers: loadPlayersMock }));

import { addLines, deleteLine, editLine } from '../../src/routes/billing.js';

function player(id: string): PlayerDoc {
  return {
    id, email: `${id}@example.com`, name: id, rank: 10, categoryId: 'cat',
    status: 'APPROVED', isAdmin: id === 'p_admin', createdAt: '2026-01-01T00:00:00.000Z',
  };
}

const post = (body: unknown): HttpRequest => ({ params: {}, json: async () => body }) as unknown as HttpRequest;
const onLine = (body: unknown, playerId = 'p_bo', lineId = 'line_1'): HttpRequest =>
  ({ params: { playerId, lineId }, json: async () => body }) as unknown as HttpRequest;

const BATCH = 'batch_3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b';
const payment = { kind: 'PAYMENT', playerId: 'p_bo', date: '2026-09-11', amountPence: 2000, method: 'CASH', note: 'Thanks' };
const item = { kind: 'ITEM', date: '2026-09-11', amountPence: 1500, label: '  Club t-shirt  ', note: '' };

const stored: AccountLine = {
  id: 'line_1', playerId: 'p_bo', kind: 'PAYMENT', date: '2026-09-11', amountPence: 2000,
  label: null, method: 'CASH', note: '', batchId: null,
  createdBy: 'p_admin', createdAt: '2026-09-11T10:00:00.000Z', updatedBy: null, updatedAt: null,
};

beforeEach(() => {
  vi.resetAllMocks();
  requireAdminMock.mockResolvedValue({ player: player('p_admin') });
  loadPlayersMock.mockImplementation(async (ids: string[]) =>
    new Map(ids.filter((id) => id !== 'p_ghost').map((id) => [id, player(id)])));
  createLineMock.mockResolvedValue('created');
});

describe('addLines', () => {
  it('records a payment for one player under a line_ id, stamped with the admin', async () => {
    const res = await addLines(post(payment));

    expect(res.status).toBe(201);
    const line = createLineMock.mock.calls[0]![0] as AccountLine;
    expect(line).toMatchObject({
      playerId: 'p_bo', kind: 'PAYMENT', date: '2026-09-11', amountPence: 2000, method: 'CASH',
      label: null, note: 'Thanks', batchId: null, createdBy: 'p_admin', updatedBy: null, updatedAt: null,
    });
    expect(line.id).toMatch(/^line_[0-9a-f-]{36}$/);
    expect(res.jsonBody).toEqual({ created: [line.id], alreadyPresent: [] });
  });

  it('adds one item line per player under the batch id, with the label trimmed', async () => {
    const res = await addLines(post({ ...item, playerIds: ['p_bo', 'p_cy'], batchId: BATCH }));

    expect(res.status).toBe(201);
    expect(createLineMock.mock.calls.map((c) => (c[0] as AccountLine).id))
      .toEqual([`${BATCH}_p_bo`, `${BATCH}_p_cy`]);
    expect(createLineMock.mock.calls[0]![0]).toMatchObject({ label: 'Club t-shirt', method: null, batchId: BATCH });
  });

  it('completes a resent batch without duplicating the lines it already wrote', async () => {
    createLineMock.mockResolvedValueOnce('exists').mockResolvedValueOnce('created');
    const res = await addLines(post({ ...item, playerIds: ['p_bo', 'p_cy'], batchId: BATCH }));
    expect(res.jsonBody).toEqual({ created: [`${BATCH}_p_cy`], alreadyPresent: [`${BATCH}_p_bo`] });
  });

  it('gives a single item without a batch a line_ id', async () => {
    await addLines(post({ ...item, playerIds: ['p_bo'] }));
    expect((createLineMock.mock.calls[0]![0] as AccountLine).id).toMatch(/^line_/);
  });

  it.each([
    [{ ...item, playerIds: ['p_bo', 'p_cy'] }, 'a batchId is required to add an item to several players'],
    [{ ...item, playerIds: ['p_bo'], batchId: 'batch_x/y' }, 'batchId must be batch_ followed by 8 to 64 letters, digits or hyphens'],
    [{ ...item, playerIds: [] }, 'playerIds must list at least one player'],
    [{ ...item, playerIds: ['p_bo'], amountPence: 0 }, 'an item needs an amount that is not zero'],
    [{ ...payment, playerId: undefined, playerIds: ['p_bo'] }, 'playerId is required'],
    [{ ...payment, batchId: BATCH }, 'a payment is recorded for one player, without a batchId'],
  ])('refuses %o and writes nothing', async (body, error) => {
    const res = await addLines(post(body));
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error });
    expect(createLineMock).not.toHaveBeenCalled();
  });

  it('refuses the whole submission when any player does not exist, naming them', async () => {
    const res = await addLines(post({ ...item, playerIds: ['p_bo', 'p_ghost'], batchId: BATCH }));
    expect(res.status).toBe(404);
    expect(res.jsonBody).toEqual({ error: 'no such player: p_ghost' });
    expect(createLineMock).not.toHaveBeenCalled();
  });
});

describe('editLine', () => {
  // Run the route's own change against the stored line, as updateLine does.
  beforeEach(() => {
    updateLineMock.mockImplementation(async (_p: string, _l: string, change: (l: AccountLine) => AccountLine | { error: string }) => {
      const next = change(stored);
      return 'error' in next ? next : { line: next };
    });
  });

  it('applies the fields it is sent and stamps who changed it', async () => {
    const res = await editLine(onLine({ amountPence: 2500, note: 'Corrected' }));

    expect(res.status).toBe(200);
    expect((res.jsonBody as { line: AccountLine }).line).toMatchObject({
      amountPence: 2500, note: 'Corrected', method: 'CASH', updatedBy: 'p_admin',
    });
    expect(updateLineMock).toHaveBeenCalledWith('p_bo', 'line_1', expect.any(Function));
  });

  it('turns a non-string note into empty, like addLines does, instead of storing null', async () => {
    const res = await editLine(onLine({ note: null }));

    expect(res.status).toBe(200);
    expect((res.jsonBody as { line: AccountLine }).line).toMatchObject({ note: '' });
  });

  it('refuses a change that breaks the rules', async () => {
    const res = await editLine(onLine({ amountPence: -5 }));
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'a payment must be more than zero' });
  });

  it('answers 404 for a line that is not there', async () => {
    updateLineMock.mockResolvedValue({ error: 'line not found', notFound: true });
    expect((await editLine(onLine({ note: 'x' }))).status).toBe(404);
  });

  it('answers 409 in its own words when the line keeps changing underneath it', async () => {
    updateLineMock.mockRejectedValue(new FakeConflictExhausted());
    const res = await editLine(onLine({ note: 'x' }));
    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({ error: 'someone else just changed this line — please try again' });
  });
});

describe('deleteLine', () => {
  it('deletes the line, or answers 404 when there is none', async () => {
    removeLineMock.mockResolvedValueOnce(true);
    expect((await deleteLine(onLine(undefined))).jsonBody).toEqual({ deleted: 'line_1' });
    expect(removeLineMock).toHaveBeenCalledWith('p_bo', 'line_1');
    removeLineMock.mockResolvedValueOnce(false);
    expect((await deleteLine(onLine(undefined))).status).toBe(404);
  });
});
