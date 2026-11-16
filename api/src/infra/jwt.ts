import { SignJWT, jwtVerify } from 'jose';

const THIRTY_DAYS_SECONDS = 30 * 24 * 60 * 60;

function secret(): Uint8Array {
  const value = process.env.JWT_SECRET;
  if (!value || value.length < 32) {
    throw new Error('JWT_SECRET must be set and at least 32 characters');
  }
  return new TextEncoder().encode(value);
}

export async function signSession(playerId: string): Promise<string> {
  return new SignJWT({ sub: playerId })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${THIRTY_DAYS_SECONDS}s`)
    .sign(secret());
}

export async function verifySession(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, secret(), { algorithms: ['HS256'] });
    return typeof payload.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

/**
 * Secure is dropped only for local HTTP runs. HttpOnly and SameSite stay in
 * both cases: this weakens transport, never scripting or cross-site access.
 */
function secureFlag(): string {
  return process.env.LOCAL_DEV === '1' ? '' : ' Secure;';
}

export function sessionCookie(token: string): string {
  return `session=${token}; HttpOnly;${secureFlag()} SameSite=Lax; Path=/; Max-Age=${THIRTY_DAYS_SECONDS}`;
}

export function clearCookie(): string {
  return `session=; HttpOnly;${secureFlag()} SameSite=Lax; Path=/; Max-Age=0`;
}
