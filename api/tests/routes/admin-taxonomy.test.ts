import { describe, it, expect, vi, beforeEach } from 'vitest';

const { deleteCategoryMock, playersQueryMock, deleteVenueMock, slotsQueryMock } = vi.hoisted(() => ({
  deleteCategoryMock: vi.fn(),
  playersQueryMock: vi.fn(),
  deleteVenueMock: vi.fn(),
  slotsQueryMock: vi.fn(),
}));

vi.mock('../../src/infra/cosmos.js', () => ({
  containers: {
    players: {
      items: { query: playersQueryMock },
    },
    categories: {
      item: () => ({ delete: deleteCategoryMock }),
    },
    slots: {
      items: { query: slotsQueryMock },
    },
    venues: {
      item: () => ({ delete: deleteVenueMock }),
    },
  },
}));

const { requireAdminMock } = vi.hoisted(() => ({ requireAdminMock: vi.fn() }));
vi.mock('../../src/infra/auth.js', () => ({
  requireAdmin: requireAdminMock,
}));

import { deleteCategory, deleteVenue } from '../../src/routes/admin-taxonomy.js';
import type { HttpRequest } from '@azure/functions';

describe('deleteCategory (route handler, mocked Cosmos + auth)', () => {
  const adminPlayer = {
    id: 'admin-1', email: 'admin@example.com', name: 'Admin One', rank: 1, categoryId: 'cat',
    status: 'APPROVED' as const, isAdmin: true, createdAt: '2026-01-01T00:00:00.000Z',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    requireAdminMock.mockResolvedValue({ player: adminPlayer });
  });

  it('refuses to delete a category that is in use', async () => {
    // Mock query returns one player with this category
    playersQueryMock.mockReturnValue({
      fetchAll: vi.fn().mockResolvedValue({
        resources: [{ id: 'player-1' }],
      }),
    });

    const req = {
      url: 'http://localhost/manage/categories/cat-1',
      params: { id: 'cat-1' },
    } as unknown as HttpRequest;

    const res = await deleteCategory(req);
    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({ error: 'this category is in use — reassign those players first' });
    expect(deleteCategoryMock).not.toHaveBeenCalled();
  });

  it('allows deletion of an unused category', async () => {
    // Mock query returns no players with this category
    playersQueryMock.mockReturnValue({
      fetchAll: vi.fn().mockResolvedValue({
        resources: [],
      }),
    });

    const req = {
      url: 'http://localhost/manage/categories/cat-1',
      params: { id: 'cat-1' },
    } as unknown as HttpRequest;

    await deleteCategory(req);
    expect(deleteCategoryMock).toHaveBeenCalled();
  });
});

describe('deleteVenue (route handler, mocked Cosmos + auth)', () => {
  const adminPlayer = {
    id: 'admin-1', email: 'admin@example.com', name: 'Admin One', rank: 1, categoryId: 'cat',
    status: 'APPROVED' as const, isAdmin: true, createdAt: '2026-01-01T00:00:00.000Z',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    requireAdminMock.mockResolvedValue({ player: adminPlayer });
  });

  it('allows deletion of a venue with only cancelled future slots', async () => {
    // Mock query returns no non-cancelled future slots (the fix: excludes cancelled)
    slotsQueryMock.mockReturnValue({
      fetchAll: vi.fn().mockResolvedValue({
        resources: [],
      }),
    });

    const req = {
      url: 'http://localhost/manage/venues/venue-1',
      params: { id: 'venue-1' },
    } as unknown as HttpRequest;

    const res = await deleteVenue(req);
    expect(res.status).toBe(200);
    expect(deleteVenueMock).toHaveBeenCalled();
  });

  it('refuses to delete a venue with genuine future non-cancelled slots', async () => {
    // Mock query returns a non-cancelled future slot
    slotsQueryMock.mockReturnValue({
      fetchAll: vi.fn().mockResolvedValue({
        resources: [{ id: 'slot-1', status: 'ALLOCATED' }],
      }),
    });

    const req = {
      url: 'http://localhost/manage/venues/venue-1',
      params: { id: 'venue-1' },
    } as unknown as HttpRequest;

    const res = await deleteVenue(req);
    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({ error: 'this venue has future slots — cancel them first' });
    expect(deleteVenueMock).not.toHaveBeenCalled();
  });
});
