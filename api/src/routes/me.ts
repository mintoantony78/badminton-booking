import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { requirePlayer } from '../infra/auth.js';
import { json } from '../infra/http.js';

/**
 * GET /api/me — spec section 8. Deliberately behind requirePlayer, not
 * requireApproved: a PENDING player has to be able to call this so the
 * frontend can learn their status is "awaiting approval" (spec section 7).
 * A REJECTED or DEACTIVATED player also resolves here rather than being
 * refused — telling them their own status is exactly what a profile
 * endpoint is for, and it leaks nothing beyond what they already know about
 * themselves.
 */
export async function getMe(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requirePlayer(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  return json(200, {
    id: who.id,
    name: who.name,
    email: who.email,
    status: who.status,
    rank: who.rank,
    categoryId: who.categoryId,
    isAdmin: who.isAdmin,
  });
}

app.http('getMe', { methods: ['GET'], route: 'me', authLevel: 'anonymous', handler: getMe });
