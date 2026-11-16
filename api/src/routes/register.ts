import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { registerPlayer } from '../services/playerService.js';
import { json, problem } from '../infra/http.js';

export async function register(req: HttpRequest): Promise<HttpResponseInit> {
  const body = (await req.json().catch(() => null)) as
    { name?: string; email?: string; phone?: string } | null;

  if (!body?.name?.trim()) return problem(400, 'name is required');
  if (!body.email?.includes('@')) return problem(400, 'a valid email address is required');

  const result = await registerPlayer({
    name: body.name,
    email: body.email,
    ...(body.phone ? { phone: body.phone } : {}),
  });
  if ('error' in result) return problem(409, result.error);

  return json(201, { status: result.player.status });
}

app.http('register', { methods: ['POST'], route: 'register', authLevel: 'anonymous', handler: register });
