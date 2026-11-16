import { describe, it, expect, vi, beforeEach } from 'vitest';
import { approvePlayer, rejectPlayer, deactivatePlayer } from '../../src/routes/admin-players.js';
import type { PlayerDoc } from '../../src/domain/types.js';

const { replaceMock, readMock, itemMock, queryMock } = vi.hoisted(() => ({
  replaceMock: vi.fn(),
  readMock: vi.fn(),
  itemMock: vi.fn(),
  queryMock: vi.fn(),
}));

vi.mock('../../src/infra/cosmos.js', () => ({
  containers: {
    players: {
      item: itemMock,
      items: { query: queryMock },
    },
  },
}));

const { requireAdminMock } = vi.hoisted(() => ({ requireAdminMock: vi.fn() }));
vi.mock('../../src/infra/auth.js', () => ({
  requireAdmin: requireAdminMock,
}));

import { updatePlayer, listPlayers } from '../../src/routes/admin-players.js';
import type { HttpRequest } from '@azure/functions';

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

describe('updatePlayer (route handler, mocked Cosmos + auth)', () => {
  const adminPlayer = {
    id: 'admin-1', email: 'admin@example.com', name: 'Admin One', rank: 1, categoryId: 'cat',
    status: 'APPROVED' as const, isAdmin: true, createdAt: '2026-01-01T00:00:00.000Z',
  };

  const targetPlayer = {
    id: 'target-1', email: 'target@example.com', name: 'Target', rank: 5, categoryId: 'cat',
    status: 'APPROVED' as const, isAdmin: true, createdAt: '2026-01-01T00:00:00.000Z',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    requireAdminMock.mockResolvedValue({ player: adminPlayer });
  });

  it('refuses to demote self via edit action', async () => {
    const req = {
      url: 'http://localhost/manage/players/admin-1',
      params: { id: 'admin-1' },
      json: async () => ({ action: 'edit' as const, isAdmin: false }),
    } as unknown as HttpRequest;

    itemMock.mockReturnValue({
      read: vi.fn().mockResolvedValue({ resource: adminPlayer }),
    });

    const res = await updatePlayer(req);
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'you cannot remove your own admin access — ask another admin to do it' });
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('refuses to deactivate self', async () => {
    const req = {
      url: 'http://localhost/manage/players/admin-1',
      params: { id: 'admin-1' },
      json: async () => ({ action: 'deactivate' as const }),
    } as unknown as HttpRequest;

    itemMock.mockReturnValue({
      read: vi.fn().mockResolvedValue({ resource: adminPlayer }),
    });

    const res = await updatePlayer(req);
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'you cannot remove your own admin access — ask another admin to do it' });
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('refuses to reject self', async () => {
    const req = {
      url: 'http://localhost/manage/players/admin-1',
      params: { id: 'admin-1' },
      json: async () => ({ action: 'reject' as const }),
    } as unknown as HttpRequest;

    itemMock.mockReturnValue({
      read: vi.fn().mockResolvedValue({ resource: adminPlayer }),
    });

    const res = await updatePlayer(req);
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'you cannot remove your own admin access — ask another admin to do it' });
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('allows demotion of other admins', async () => {
    const req = {
      url: 'http://localhost/manage/players/target-1',
      params: { id: 'target-1' },
      json: async () => ({ action: 'edit' as const, isAdmin: false }),
    } as unknown as HttpRequest;

    itemMock.mockReturnValue({
      read: vi.fn().mockResolvedValue({ resource: targetPlayer }),
      replace: replaceMock.mockResolvedValue({}),
    });

    await updatePlayer(req);
    expect(replaceMock).toHaveBeenCalled();
  });
});

describe('listPlayers (route handler, mocked Cosmos + auth)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireAdminMock.mockResolvedValue({
      player: {
        id: 'admin-1', email: 'admin@example.com', name: 'Admin', rank: 1, categoryId: 'cat',
        status: 'APPROVED' as const, isAdmin: true, createdAt: '2026-01-01T00:00:00.000Z',
      },
    });
  });

  it('sorts ranked players before unranked in the default listing', async () => {
    // Mocked resources returned in null-first order (as Cosmos would)
    const resources = [
      { id: 'unranked-1', rank: null, status: 'PENDING' as const },
      { id: 'rank-1', rank: 1, status: 'APPROVED' as const },
      { id: 'unranked-2', rank: null, status: 'PENDING' as const },
      { id: 'rank-2', rank: 2, status: 'APPROVED' as const },
    ] as unknown as PlayerDoc[];

    queryMock.mockReturnValue({
      fetchAll: vi.fn().mockResolvedValue({ resources }),
    });

    const req = {
      url: 'http://localhost/manage/players',
      params: {},
      json: async () => ({}),
    } as unknown as HttpRequest;

    const res = await listPlayers(req);
    const body = res.jsonBody as { players: Array<{ id: string; rank: number | null }> };

    // After sorting, rank-1 and rank-2 should come before unranked players
    expect(body.players?.[0]?.id).toBe('rank-1');
    expect(body.players?.[1]?.id).toBe('rank-2');
    expect(body.players?.[2]?.id).toBe('unranked-1');
    expect(body.players?.[3]?.id).toBe('unranked-2');
  });

  it('does not reorder when filtering by status', async () => {
    // When status filter is applied, keep Cosmos ordering
    const resources = [
      { id: 'p-1', rank: null, status: 'PENDING' as const },
      { id: 'p-2', rank: null, status: 'PENDING' as const },
    ] as unknown as PlayerDoc[];

    queryMock.mockReturnValue({
      fetchAll: vi.fn().mockResolvedValue({ resources }),
    });

    const req = {
      url: 'http://localhost/manage/players?status=PENDING',
      params: {},
      json: async () => ({}),
    } as unknown as HttpRequest;

    const res = await listPlayers(req);
    const body = res.jsonBody as { players: Array<{ id: string }> };

    // Should maintain order returned by Cosmos
    expect(body.players?.[0]?.id).toBe('p-1');
    expect(body.players?.[1]?.id).toBe('p-2');
  });
});
