import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HttpRequest } from '@azure/functions';
import type { PlayerDoc } from '../../src/domain/types.js';

const {
  playerItemMock, playerReplaceMock, playerReadMock, playerDeleteMock,
  slotQueryMock, categoryReadMock, indexReadMock, indexDeleteMock,
} = vi.hoisted(() => ({
  playerItemMock: vi.fn(), playerReplaceMock: vi.fn(), playerReadMock: vi.fn(),
  playerDeleteMock: vi.fn(), slotQueryMock: vi.fn(), categoryReadMock: vi.fn(),
  indexReadMock: vi.fn(), indexDeleteMock: vi.fn(),
}));

vi.mock('../../src/infra/cosmos.js', () => ({
  containers: {
    players: { item: playerItemMock },
    slots: { items: { query: slotQueryMock } },
    categories: { item: () => ({ read: categoryReadMock }) },
    emailIndex: { item: () => ({ read: indexReadMock, delete: indexDeleteMock }) },
  },
}));

const { requireAdminMock } = vi.hoisted(() => ({ requireAdminMock: vi.fn() }));
vi.mock('../../src/infra/auth.js', () => ({ requireAdmin: requireAdminMock }));

const { queueEmailMock } = vi.hoisted(() => ({ queueEmailMock: vi.fn() }));
vi.mock('../../src/infra/email.js', () => ({ queueEmail: queueEmailMock }));

const { registerPlayerMock } = vi.hoisted(() => ({ registerPlayerMock: vi.fn() }));
vi.mock('../../src/services/playerService.js', () => ({ registerPlayer: registerPlayerMock }));

const { hasAccountLinesMock } = vi.hoisted(() => ({ hasAccountLinesMock: vi.fn() }));
vi.mock('../../src/services/billingService.js', () => ({ hasAccountLines: hasAccountLinesMock }));

import { createPlayer, deletePlayer } from '../../src/routes/admin-players.js';

const admin: PlayerDoc = {
  id: 'admin-1', email: 'admin@example.com', name: 'Ada', rank: 1, categoryId: 'cat-advanced',
  status: 'APPROVED', isAdmin: true, createdAt: '2026-01-01T00:00:00.000Z',
};

const fresh: PlayerDoc = {
  id: 'p_new', email: 'new@example.com', name: 'Nia', rank: null, categoryId: null,
  status: 'PENDING', isAdmin: false, createdAt: '2026-09-06T09:00:00.000Z',
};

const post = (body: unknown): HttpRequest =>
  ({ url: 'http://localhost/api/manage/players', json: async () => body }) as unknown as HttpRequest;

const del = (id: string): HttpRequest =>
  ({ url: `http://localhost/api/manage/players/${id}`, params: { id } }) as unknown as HttpRequest;

beforeEach(() => {
  vi.resetAllMocks();
  requireAdminMock.mockResolvedValue({ player: admin });
  registerPlayerMock.mockResolvedValue({ player: fresh });
  playerItemMock.mockReturnValue({
    read: playerReadMock, replace: playerReplaceMock, delete: playerDeleteMock,
  });
  categoryReadMock.mockResolvedValue({ resource: { id: 'cat-beginner', name: 'Beginner' } });
  slotQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
  indexReadMock.mockResolvedValue({ resource: null });
  hasAccountLinesMock.mockResolvedValue(false);
});

describe('createPlayer', () => {
  const body = { name: 'Nia', email: 'new@example.com', rank: 12, categoryId: 'cat-beginner' };

  it('claims the address through the registration path, then approves in the same request', async () => {
    const res = await createPlayer(post(body));
    expect(res.status).toBe(201);

    // notify: false — the member gets the approval email below and nothing else,
    // and no admin is told a registration is waiting for them.
    expect(registerPlayerMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Nia', email: 'new@example.com', notify: false }),
    );
    expect(playerReplaceMock).toHaveBeenCalledWith(expect.objectContaining({
      id: 'p_new', status: 'APPROVED', rank: 12, categoryId: 'cat-beginner',
      approvedBy: 'admin-1', isAdmin: false,
    }));
    expect(queueEmailMock).toHaveBeenCalledWith(
      'new@example.com', 'REGISTRATION_APPROVED', { rank: 12, category: 'Beginner' },
    );
  });

  it('makes an admin when asked, and an ordinary member otherwise', async () => {
    await createPlayer(post({ ...body, isAdmin: true }));
    expect(playerReplaceMock).toHaveBeenCalledWith(expect.objectContaining({ isAdmin: true }));
  });

  it.each([
    [{ ...body, name: '  ' }, 'name is required'],
    [{ ...body, email: 'nope' }, 'a valid email address is required'],
    [{ ...body, rank: 0 }, 'rank must be a whole number of 1 or more'],
    [{ ...body, rank: 2.5 }, 'rank must be a whole number of 1 or more'],
    [{ ...body, categoryId: '' }, 'a category is required'],
  ])('refuses %o without claiming the address', async (input, error) => {
    const res = await createPlayer(post(input));
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error });
    // The order matters: a rejected field after the claim would strand a
    // PENDING player behind a request that answered 400.
    expect(registerPlayerMock).not.toHaveBeenCalled();
  });

  it('passes on the registration path’s own refusal of a taken address', async () => {
    registerPlayerMock.mockResolvedValue({ error: 'that email address is already registered' });
    const res = await createPlayer(post(body));
    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({ error: 'that email address is already registered' });
    expect(playerReplaceMock).not.toHaveBeenCalled();
  });

  it('refuses a caller the admin guard rejects, before anything is written', async () => {
    requireAdminMock.mockResolvedValue({ response: { status: 403, jsonBody: { error: 'admins only' } } });
    expect((await createPlayer(post(body))).status).toBe(403);
    expect(registerPlayerMock).not.toHaveBeenCalled();
  });
});

describe('deletePlayer', () => {
  const target: PlayerDoc = {
    id: 'p_gone', email: 'Gone@Example.com', name: 'Gus', rank: 51, categoryId: 'cat-beginner',
    status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z',
  };

  it('deletes the player and gives their address back', async () => {
    playerReadMock.mockResolvedValue({ resource: target });
    indexReadMock.mockResolvedValue({ resource: { id: 'gone@example.com', playerId: 'p_gone' } });

    const res = await deletePlayer(del('p_gone'));
    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ deleted: 'p_gone' });
    expect(playerDeleteMock).toHaveBeenCalled();
    expect(indexDeleteMock).toHaveBeenCalled();
  });

  it('leaves an index row alone once it points at somebody else', async () => {
    playerReadMock.mockResolvedValue({ resource: target });
    indexReadMock.mockResolvedValue({ resource: { id: 'gone@example.com', playerId: 'p_other' } });

    await deletePlayer(del('p_gone'));
    expect(playerDeleteMock).toHaveBeenCalled();
    expect(indexDeleteMock).not.toHaveBeenCalled();
  });

  it('refuses to delete anyone who has ever booked, and says what to do instead', async () => {
    playerReadMock.mockResolvedValue({ resource: target });
    slotQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [{ id: 's1' }, { id: 's2' }] }) });

    const res = await deletePlayer(del('p_gone'));
    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({
      error: 'this player has bookings on 2 slots and deleting them would erase their name '
        + 'from the club history — deactivate them instead',
    });
    expect(playerDeleteMock).not.toHaveBeenCalled();
  });

  it('counts one slot in the singular', async () => {
    playerReadMock.mockResolvedValue({ resource: target });
    slotQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [{ id: 's1' }] }) });
    expect((await deletePlayer(del('p_gone'))).jsonBody)
      .toMatchObject({ error: expect.stringContaining('bookings on 1 slot and') });
  });

  it('refuses to delete the caller themselves', async () => {
    playerReadMock.mockResolvedValue({ resource: admin });
    const res = await deletePlayer(del('admin-1'));
    expect(res.status).toBe(400);
    expect(playerDeleteMock).not.toHaveBeenCalled();
  });

  it('answers 404 for someone who is not there', async () => {
    playerReadMock.mockResolvedValue({ resource: undefined });
    expect((await deletePlayer(del('nobody'))).status).toBe(404);
  });

  it('refuses a caller the admin guard rejects', async () => {
    requireAdminMock.mockResolvedValue({ response: { status: 403, jsonBody: { error: 'admins only' } } });
    expect((await deletePlayer(del('p_gone'))).status).toBe(403);
    expect(playerReadMock).not.toHaveBeenCalled();
  });

  it('refuses to delete anyone with charges or payments on their account, even if they never booked', async () => {
    playerReadMock.mockResolvedValue({ resource: target });
    hasAccountLinesMock.mockResolvedValue(true);

    const res = await deletePlayer(del('p_gone'));

    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({
      error: 'this player has charges or payments on their account and deleting them would lose that record '
        + '— deactivate them instead',
    });
    expect(hasAccountLinesMock).toHaveBeenCalledWith('p_gone');
    expect(playerDeleteMock).not.toHaveBeenCalled();
  });
});
