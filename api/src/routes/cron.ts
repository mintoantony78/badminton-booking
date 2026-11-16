import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { requireCronSecret } from '../infra/auth.js';
import { json } from '../infra/http.js';
import { runTick } from '../services/tickService.js';

export async function tick(req: HttpRequest): Promise<HttpResponseInit> {
  const denied = requireCronSecret(req);
  if (denied) return denied;
  return json(200, await runTick());
}

app.http('cronTick', { methods: ['POST'], route: 'cron/tick', authLevel: 'anonymous', handler: tick });
