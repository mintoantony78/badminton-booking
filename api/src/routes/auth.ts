import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { consumeMagicLink, findPlayerByEmail, issueMagicLink } from '../services/playerService.js';
import { clearCookie, sessionCookie, signSession } from '../infra/jwt.js';
import { json } from '../infra/http.js';

function baseUrl(): string {
  const value = process.env.PUBLIC_BASE_URL;
  if (!value) throw new Error('PUBLIC_BASE_URL must be set');
  return value.replace(/\/$/, '');
}

export async function requestLink(req: HttpRequest): Promise<HttpResponseInit> {
  const body = (await req.json().catch(() => null)) as { email?: string } | null;
  if (body?.email?.includes('@')) {
    await issueMagicLink(body.email, baseUrl());
  }
  // Always the same answer, so the endpoint cannot enumerate members.
  return json(200, { sent: true });
}

export async function callback(req: HttpRequest): Promise<HttpResponseInit> {
  const token = new URL(req.url).searchParams.get('token');
  if (!token) return { status: 302, headers: { Location: `${baseUrl()}/sign-in?error=missing` } };

  const playerId = await consumeMagicLink(token);
  if (!playerId) {
    return { status: 302, headers: { Location: `${baseUrl()}/sign-in?error=expired` } };
  }

  return {
    status: 302,
    headers: { Location: `${baseUrl()}/`, 'Set-Cookie': sessionCookie(await signSession(playerId)) },
  };
}

export async function logout(): Promise<HttpResponseInit> {
  return { status: 200, jsonBody: { ok: true }, headers: { 'Set-Cookie': clearCookie() } };
}

/**
 * A standing, bookmarkable sign-in link — for demos, never for production.
 * It exists only when DEV_AUTH_KEY is set (absent by default in every real
 * deployment) and only answers a request whose own `key` matches it; either
 * a missing key or a wrong one gets the same 404 a nonexistent route would,
 * the same reasoning requestLink uses for its always-200: someone probing
 * without the secret learns nothing about whether this feature exists.
 */
export async function devLogin(req: HttpRequest): Promise<HttpResponseInit> {
  const devKey = process.env.DEV_AUTH_KEY;
  const url = new URL(req.url);
  if (!devKey || url.searchParams.get('key') !== devKey) {
    return json(404, { error: 'not found' });
  }

  const email = url.searchParams.get('email');
  if (!email) return json(400, { error: 'email is required' });

  const player = await findPlayerByEmail(email);
  // The same gate issueMagicLink applies to who even gets sent a link: a
  // rejected or deactivated address never signs in, standing link or not.
  if (!player || (player.status !== 'APPROVED' && player.status !== 'PENDING')) {
    return json(404, { error: 'no matching player' });
  }

  return {
    status: 302,
    headers: { Location: `${baseUrl()}/`, 'Set-Cookie': sessionCookie(await signSession(player.id)) },
  };
}

app.http('requestLink', { methods: ['POST'], route: 'auth/request-link', authLevel: 'anonymous', handler: requestLink });
app.http('authCallback', { methods: ['GET'], route: 'auth/callback', authLevel: 'anonymous', handler: callback });
app.http('logout', { methods: ['POST'], route: 'auth/logout', authLevel: 'anonymous', handler: logout });
app.http('devLogin', { methods: ['GET'], route: 'auth/dev-login', authLevel: 'anonymous', handler: devLogin });
