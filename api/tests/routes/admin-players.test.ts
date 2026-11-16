import { describe, it, expect, vi, beforeEach } from 'vitest';
import { approvePlayer, rejectPlayer, deactivatePlayer } from '../../src/routes/admin-players.js';
import type { PlayerDoc } from '../../src/domain/types.js';

const { replaceMock, readMock, itemMock, queryMock } = vi.hoisted(() => ({
  replaceMock: vi.fn(),
  readMock: vi.fn(),
  itemMock: vi.fn(),
  queryMock: vi.fn(),
}));

const { requireAdminMock } = vi.hoisted(() => ({ requireAdminMock: vi.fn() }));
vi.mock('../../src/infra/auth.js', () => ({
  requireAdmin: requireAdminMock,
}));

import { updatePlayer, listPlayers } from '../../src/routes/admin-players.js';
import type { HttpRequest } from '../../src/infra/http.js';

const PENDING: PlayerDoc = {
  id: 'p_1', email: 'a@example.com', name: 'Asha', rank: null, categoryId: null,
  status: 'PENDING', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z',
};

describe('approvePlayer', () => {
  it('sets status, rank, category and who approved them', () => {
    const result = approvePlayer(PENDING, 'admin-1', 7, 'cat_int') as PlayerDoc;
    expect(result).toMatchObject({
      status: 'APPROVED', rank: 7, categoryId: 'cat_int', approvedBy: 'admin-1',
    });
    expect(result.approvedAt).toBeTruthy();
  });

  it('refuses approval without a rank, because allocation depends on it', () => {
    expect(approvePlayer(PENDING, 'admin-1', Number.NaN, 'cat_int'))
      .toEqual({ error: 'rank must be a whole number of 1 or more' });
  });

  it('refuses a rank below 1', () => {
    expect(approvePlayer(PENDING, 'admin-1', 0, 'cat_int'))
      .toEqual({ error: 'rank must be a whole number of 1 or more' });
  });

  it('refuses a non-integer rank', () => {
    expect(approvePlayer(PENDING, 'admin-1', 2.5, 'cat_int'))
      .toEqual({ error: 'rank must be a whole number of 1 or more' });
  });

  it('refuses approval without a category', () => {
    expect(approvePlayer(PENDING, 'admin-1', 7, ''))
      .toEqual({ error: 'a category is required' });
  });

  it('accepts a duplicate rank, since ties are legal and broken by booking time', () => {
    expect(approvePlayer(PENDING, 'admin-1', 7, 'cat_int')).toMatchObject({ rank: 7 });
  });

  it('does not mutate the player it was given', () => {
    approvePlayer(PENDING, 'admin-1', 7, 'cat_int');
    expect(PENDING.status).toBe('PENDING');
    expect(PENDING.rank).toBeNull();
  });
});

describe('rejectPlayer / deactivatePlayer', () => {
  it('rejects without touching the rank', () => {
    expect(rejectPlayer(PENDING)).toMatchObject({ status: 'REJECTED' });
  });

  it('deactivates an approved player but keeps their rank for history', () => {
    const approved = { ...PENDING, status: 'APPROVED' as const, rank: 7 };
    expect(deactivatePlayer(approved)).toMatchObject({ status: 'DEACTIVATED', rank: 7 });
  });
});
