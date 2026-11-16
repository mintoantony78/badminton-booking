import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HttpRequest } from '@azure/functions';

const { playersItem, indexItem } = vi.hoisted(() => ({
  playersItem: vi.fn(),
  indexItem: vi.fn(),
}));

vi.mock('../../src/infra/cosmos.js', () => ({
  containers: {
    players: { item: playersItem },
    emailIndex: { item: indexItem },
  },
}));

import { devLogin } from '../../src/routes/auth.js';

const APPROVED = { id: 'p_1', email: 'a@example.com', status: 'APPROVED' };

function indexHit(playerId: string | null) {
  indexItem.mockReturnValue({ read: async () => ({ resource: playerId ? { playerId } : undefined }) });
}

function req(query: string): HttpRequest {
  return { url: `https://club.example/api/auth/dev-login${query}` } as unknown as HttpRequest;
}

describe('devLogin', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    delete process.env.DEV_AUTH_KEY;
    process.env.PUBLIC_BASE_URL = 'https://club.example';
    process.env.JWT_SECRET = 'a-test-secret-that-is-at-least-32-bytes-long';
  });

  it('answers 404 when DEV_AUTH_KEY is unset — the route must be inert by default', async () => {
    const res = await devLogin(req('?email=a@example.com&key=anything'));
    expect(res.status).toBe(404);
  });

  it('answers 404 for the right shape of request but the wrong key', async () => {
    process.env.DEV_AUTH_KEY = 'the-real-secret';
    const res = await devLogin(req('?email=a@example.com&key=guessed'));
    expect(res.status).toBe(404);
  });

  it('answers 404 for a missing key even when DEV_AUTH_KEY is set', async () => {
    process.env.DEV_AUTH_KEY = 'the-real-secret';
    const res = await devLogin(req('?email=a@example.com'));
    expect(res.status).toBe(404);
  });

  it('answers 404 for an unknown email, even with the correct key', async () => {
    process.env.DEV_AUTH_KEY = 'the-real-secret';
    indexHit(null);
    const res = await devLogin(req('?email=nobody@example.com&key=the-real-secret'));
    expect(res.status).toBe(404);
  });

  it('answers 404 for a REJECTED or DEACTIVATED player — the same gate issueMagicLink applies', async () => {
    process.env.DEV_AUTH_KEY = 'the-real-secret';
    for (const status of ['REJECTED', 'DEACTIVATED']) {
      indexHit('p_1');
      playersItem.mockReturnValue({ read: async () => ({ resource: { ...APPROVED, status } }) });
      const res = await devLogin(req('?email=a@example.com&key=the-real-secret'));
      expect(res.status).toBe(404);
    }
  });

  it('signs an APPROVED player in and redirects home, cookie set', async () => {
    process.env.DEV_AUTH_KEY = 'the-real-secret';
    indexHit('p_1');
    playersItem.mockReturnValue({ read: async () => ({ resource: APPROVED }) });

    const res = await devLogin(req('?email=a@example.com&key=the-real-secret'));
    const headers = res.headers as Record<string, string>;

    expect(res.status).toBe(302);
    expect(headers.Location).toBe('https://club.example/');
    expect(headers['Set-Cookie']).toMatch(/^session=.+HttpOnly/);
  });

  it('signs a PENDING player in too — they may sign in even though they cannot book', async () => {
    process.env.DEV_AUTH_KEY = 'the-real-secret';
    indexHit('p_1');
    playersItem.mockReturnValue({ read: async () => ({ resource: { ...APPROVED, status: 'PENDING' } }) });

    const res = await devLogin(req('?email=a@example.com&key=the-real-secret'));

    expect(res.status).toBe(302);
  });
});
