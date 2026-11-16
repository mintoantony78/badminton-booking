import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SignJWT } from 'jose';
import { signSession, verifySession, sessionCookie, clearCookie } from '../../src/infra/jwt.js';

describe('session tokens', () => {
  beforeEach(() => {
    process.env.JWT_SECRET = 'a-test-secret-that-is-at-least-32-bytes-long';
  });

  it('round-trips a player id', async () => {
    const token = await signSession('p_123');
    expect(await verifySession(token)).toBe('p_123');
  });

  it('rejects a tampered token', async () => {
    const token = await signSession('p_123');
    expect(await verifySession(`${token}x`)).toBeNull();
  });

  it('rejects a token signed with a different secret', async () => {
    const token = await signSession('p_123');
    process.env.JWT_SECRET = 'a-completely-different-secret-value-32bytes';
    expect(await verifySession(token)).toBeNull();
  });

  it('rejects garbage without throwing', async () => {
    expect(await verifySession('not-a-jwt')).toBeNull();
  });

  it('rejects a token signed with a non-HS256 algorithm, even under the correct secret', async () => {
    // A raw octet secret is valid key material for HS256, HS384 and HS512 alike,
    // so without pinning `algorithms: ['HS256']` this token verifies successfully.
    const secretBytes = new TextEncoder().encode(process.env.JWT_SECRET);
    const token = await new SignJWT({ sub: 'p_123' })
      .setProtectedHeader({ alg: 'HS384' })
      .setIssuedAt()
      .setExpirationTime('30d')
      .sign(secretBytes);

    expect(await verifySession(token)).toBeNull();
  });

  it('builds a hardened cookie', () => {
    const cookie = sessionCookie('abc');
    expect(cookie).toContain('session=abc');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Max-Age=2592000'); // 30 days
    expect(cookie).toContain('Path=/');
  });

  it('clears the cookie with an immediate expiry', () => {
    expect(clearCookie()).toContain('Max-Age=0');
  });

  it('omits Secure only when LOCAL_DEV is set', () => {
    vi.stubEnv('LOCAL_DEV', '1');
    expect(sessionCookie('tok')).not.toContain('Secure');
    expect(clearCookie()).not.toContain('Secure');
  });

  it('sets Secure by default', () => {
    vi.unstubAllEnvs();
    expect(sessionCookie('tok')).toContain('Secure');
    expect(clearCookie()).toContain('Secure');
  });

  it('keeps HttpOnly and SameSite even in local dev', () => {
    vi.stubEnv('LOCAL_DEV', '1');
    const cookie = sessionCookie('tok');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
  });
});
