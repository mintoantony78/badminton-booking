import type { HttpRequest, HttpResponseInit } from '@azure/functions';
import { containers } from './cosmos.js';
import { verifySession } from './jwt.js';
import { problem } from './http.js';
import type { PlayerDoc } from '../domain/types.js';

function cookieValue(req: HttpRequest, name: string): string | null {
  const header = req.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

/**
 * A guard result. Deliberately a wrapper: PlayerDoc and HttpResponseInit BOTH have
 * a `status` property, so a bare union cannot be discriminated with `'status' in x`.
 */
export type Guarded = { player: PlayerDoc } | { response: HttpResponseInit };

/** Authenticated, but says nothing about approval. Use for /api/me and slot listing. */
export async function requirePlayer(req: HttpRequest): Promise<Guarded> {
  const token = cookieValue(req, 'session');
  if (!token) return { response: problem(401, 'sign in to continue') };

  const playerId = await verifySession(token);
  if (!playerId) return { response: problem(401, 'your session has expired — sign in again') };

  // Deliberately a fresh read: cookie claims are never trusted for authorisation.
  const { resource } = await containers.players.item(playerId, playerId).read<PlayerDoc>();
  if (!resource) return { response: problem(401, 'your session has expired — sign in again') };
  return { player: resource };
}

export async function requireApproved(req: HttpRequest): Promise<Guarded> {
  const auth = await requirePlayer(req);
  if ('response' in auth) return auth;
  if (auth.player.status !== 'APPROVED') {
    return { response: problem(403, 'your registration is not approved yet') };
  }
  return auth;
}

export async function requireAdmin(req: HttpRequest): Promise<Guarded> {
  const auth = await requireApproved(req);
  if ('response' in auth) return auth;
  if (!auth.player.isAdmin) return { response: problem(403, 'admin only') };
  return auth;
}

export function requireCronSecret(req: HttpRequest): HttpResponseInit | null {
  const expected = process.env.CRON_SECRET;
  const provided = req.headers.get('x-cron-secret');
  // An endpoint that cannot authenticate anyone must refuse everyone: a missing
  // CRON_SECRET fails closed with the same 401 spec §10 mandates for a bad
  // secret, rather than throwing a 500 that leaks the misconfiguration. `!expected`
  // also covers CRON_SECRET being set to the empty string, and the explicit
  // `!provided` check means a caller sending no header (or an empty one) can
  // never match an unset (falsy) `expected` by coincidence.
  if (!expected || !provided) return problem(401, 'unauthorised');
  return provided === expected ? null : problem(401, 'unauthorised');
}
