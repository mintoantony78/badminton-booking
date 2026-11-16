import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AccountLine } from '../../src/domain/types.js';

const { readItemMock, replaceMock, createMock, lineItemMock, deleteMock, playersQueryMock } = vi.hoisted(() => ({
  readItemMock: vi.fn(), replaceMock: vi.fn(), createMock: vi.fn(),
  lineItemMock: vi.fn(), deleteMock: vi.fn(), playersQueryMock: vi.fn(),
}));

vi.mock('../../src/infra/cosmos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/infra/cosmos.js')>();
  return {
    withEtagRetry: actual.withEtagRetry,
    ConflictExhausted: actual.ConflictExhausted,
    readItem: readItemMock,
    replaceWithEtag: replaceMock,
    containers: {
      accountLines: { items: { create: createMock }, item: lineItemMock },
      players: { items: { query: playersQueryMock } },
    },
  };
});

import { allPlayerIds, createLine, removeLine, updateLine } from '../../src/services/billingService.js';

const stored: AccountLine = {
  id: 'line_1', playerId: 'p_bo', kind: 'PAYMENT', date: '2026-09-11', amountPence: 2000,
  label: null, method: 'CASH', note: '', batchId: null,
  createdBy: 'p_admin', createdAt: '2026-09-11T10:00:00.000Z', updatedBy: null, updatedAt: null, _etag: 'e1',
};

beforeEach(() => {
  vi.resetAllMocks();
  lineItemMock.mockReturnValue({ delete: deleteMock });
  replaceMock.mockResolvedValue(undefined);
});

describe('createLine', () => {
  it('reports a new line as created, and one whose id is already there as existing', async () => {
    createMock.mockResolvedValueOnce({});
    expect(await createLine(stored)).toBe('created');
    createMock.mockRejectedValueOnce({ code: 409 });
    expect(await createLine(stored)).toBe('exists');
  });

  it('rethrows any other failure', async () => {
    createMock.mockRejectedValueOnce({ code: 503 });
    await expect(createLine(stored)).rejects.toEqual({ code: 503 });
  });
});

describe('updateLine', () => {
  it('reads the line in its player’s partition and writes the change under its etag', async () => {
    readItemMock.mockResolvedValue(stored);

    const result = await updateLine('p_bo', 'line_1', (line) => ({ ...line, amountPence: 2500 }));

    expect(readItemMock).toHaveBeenCalledWith(expect.anything(), 'line_1', 'p_bo');
    expect(replaceMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ amountPence: 2500 }), 'p_bo', 'e1');
    expect(result).toEqual({ line: { ...stored, amountPence: 2500 } });
  });

  it('says not found for a line that is not there', async () => {
    readItemMock.mockResolvedValue(null);
    expect(await updateLine('p_bo', 'line_x', (l) => l)).toEqual({ error: 'line not found', notFound: true });
  });

  it('passes the change’s refusal back without writing', async () => {
    readItemMock.mockResolvedValue(stored);
    expect(await updateLine('p_bo', 'line_1', () => ({ error: 'a payment must be more than zero' })))
      .toEqual({ error: 'a payment must be more than zero' });
    expect(replaceMock).not.toHaveBeenCalled();
  });
});

describe('removeLine', () => {
  it('deletes the line from its player’s partition, and says false when it was not there', async () => {
    deleteMock.mockResolvedValueOnce({});
    expect(await removeLine('p_bo', 'line_1')).toBe(true);
    expect(lineItemMock).toHaveBeenCalledWith('line_1', 'p_bo');
    deleteMock.mockRejectedValueOnce({ code: 404 });
    expect(await removeLine('p_bo', 'line_1')).toBe(false);
  });
});

describe('allPlayerIds', () => {
  it('lists every player id', async () => {
    playersQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: ['p_bo', 'p_cy'] }) });
    expect(await allPlayerIds()).toEqual(['p_bo', 'p_cy']);
    expect(playersQueryMock).toHaveBeenCalledWith({ query: 'SELECT VALUE c.id FROM c' });
  });
});
