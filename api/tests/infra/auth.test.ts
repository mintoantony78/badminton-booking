import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PlayerDoc } from '../../src/domain/types.js';

const read = vi.fn();
vi.mock('../../src/infra/players.js', () => ({
  getPlayer: async () => ((await read()) as { resource?: unknown } | undefined)?.resource ?? null,
}));

import { requirePlayer, requireApproved, requireAdmin, requireCronSecret } from '../../src/infra/auth.js';
import { signSession } from '../../src/infra/jwt.js';

function request(cookie?: string, headers: Record<string, string> = {}) {
  const all = new Map(Object.entries(cookie ? { ...headers, cookie } : headers));
  return { headers: { get: (k: string) => all.get(k.toLowerCase()) ?? null } } as never;
}

const APPROVED: PlayerDoc = {
  id: 'p_1', email: 'a@example.com', name: 'A', rank: 5, categoryId: 'cat',
  status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z',
};

describe('request guards', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    process.env.JWT_SECRET = 'a-test-secret-that-is-at-least-32-bytes-long';
    process.env.CRON_SECRET = 'cron-secret';
  });

  it('rejects a request with no cookie', async () => {
    expect(await requirePlayer(request())).toEqual({ response: expect.objectContaining({ status: 401 }) });
  });

  it('resolves the player from a valid cookie', async () => {
    read.mockResolvedValue({ resource: APPROVED });
    const token = await signSession('p_1');
    expect(await requirePlayer(request(`session=${token}`))).toEqual({ player: APPROVED });
  });

  it('a successful guard is not mistaken for a response', async () => {
    // PlayerDoc has a `status` property of its own; the wrapper is what keeps a
    // successful guard from being returned to the browser as an HTTP response.
    read.mockResolvedValue({ resource: APPROVED });
    const token = await signSession('p_1');
    const result = await requirePlayer(request(`session=${token}`));
    expect('response' in result).toBe(false);
  });

  it('rejects when the player document has vanished', async () => {
    read.mockResolvedValue({ resource: undefined });
    const token = await signSession('p_1');
    expect(await requirePlayer(request(`session=${token}`)))
      .toEqual({ response: expect.objectContaining({ status: 401 }) });
  });

  it('requireApproved rejects a PENDING player with 403', async () => {
    read.mockResolvedValue({ resource: { ...APPROVED, status: 'PENDING' } });
    const token = await signSession('p_1');
    expect(await requireApproved(request(`session=${token}`)))
      .toEqual({ response: expect.objectContaining({ status: 403 }) });
  });

  it('requireApproved rejects a DEACTIVATED player', async () => {
    read.mockResolvedValue({ resource: { ...APPROVED, status: 'DEACTIVATED' } });
    const token = await signSession('p_1');
    expect(await requireApproved(request(`session=${token}`)))
      .toEqual({ response: expect.objectContaining({ status: 403 }) });
  });

  it('requireAdmin rejects an approved non-admin', async () => {
    read.mockResolvedValue({ resource: APPROVED });
    const token = await signSession('p_1');
    expect(await requireAdmin(request(`session=${token}`)))
      .toEqual({ response: expect.objectContaining({ status: 403 }) });
  });

  it('requireAdmin re-reads the document, so a revoked admin is refused immediately', async () => {
    read.mockResolvedValue({ resource: { ...APPROVED, isAdmin: false } });
    const token = await signSession('p_1'); // issued while they were an admin
    expect(await requireAdmin(request(`session=${token}`)))
      .toEqual({ response: expect.objectContaining({ status: 403 }) });
  });

  it('requireAdmin admits an admin', async () => {
    read.mockResolvedValue({ resource: { ...APPROVED, isAdmin: true } });
    const token = await signSession('p_1');
    expect(await requireAdmin(request(`session=${token}`)))
      .toMatchObject({ player: { id: 'p_1' } });
  });

  it('requireCronSecret rejects a missing or wrong header', () => {
    expect(requireCronSecret(request(undefined, {}))).toMatchObject({ status: 401 });
    expect(requireCronSecret(request(undefined, { 'x-cron-secret': 'wrong' }))).toMatchObject({ status: 401 });
  });

  it('requireCronSecret admits the right header', () => {
    expect(requireCronSecret(request(undefined, { 'x-cron-secret': 'cron-secret' }))).toBeNull();
  });

  it('requireCronSecret fails closed with 401 (not a thrown error) when CRON_SECRET is unset', () => {
    delete process.env.CRON_SECRET;
    expect(() => requireCronSecret(request(undefined, {}))).not.toThrow();
    expect(requireCronSecret(request(undefined, {}))).toMatchObject({ status: 401 });
  });

  it('requireCronSecret never lets an empty or absent header match an unset secret', () => {
    delete process.env.CRON_SECRET;
    expect(requireCronSecret(request(undefined, { 'x-cron-secret': '' }))).toMatchObject({ status: 401 });
    expect(requireCronSecret(request(undefined, {}))).toMatchObject({ status: 401 });
  });
});
