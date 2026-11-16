import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PlayerDoc } from '../../src/domain/types.js';

const { requirePlayerMock } = vi.hoisted(() => ({ requirePlayerMock: vi.fn() }));
vi.mock('../../src/infra/auth.js', () => ({
  requirePlayer: requirePlayerMock,
}));

import { getMe } from '../../src/routes/me.js';
import type { HttpRequest } from '../../src/infra/http.js';

function player(over: Partial<PlayerDoc> = {}): PlayerDoc {
  return {
    id: 'p_1', email: 'a@example.com', name: 'Asha', rank: 7, categoryId: 'cat_int',
    status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z', ...over,
  };
}

describe('getMe', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns the profile fields for an APPROVED player', async () => {
    requirePlayerMock.mockResolvedValue({ player: player() });
    const res = await getMe({} as unknown as HttpRequest);
    expect(res.status).toBe(200);
    expect(res.jsonBody).toMatchObject({
      id: 'p_1', name: 'Asha', email: 'a@example.com',
      status: 'APPROVED', rank: 7, categoryId: 'cat_int', isAdmin: false,
    });
  });

  it('tells a PENDING player their own status, so the frontend can render "awaiting approval"', async () => {
    requirePlayerMock.mockResolvedValue({ player: player({ status: 'PENDING', rank: null, categoryId: null }) });
    const res = await getMe({} as unknown as HttpRequest);
    expect(res.status).toBe(200);
    expect(res.jsonBody).toMatchObject({ status: 'PENDING' });
  });

  it('rejects when there is no valid session', async () => {
    requirePlayerMock.mockResolvedValue({ response: { status: 401, jsonBody: { error: 'sign in to continue' } } });
    const res = await getMe({} as unknown as HttpRequest);
    expect(res.status).toBe(401);
  });
});
