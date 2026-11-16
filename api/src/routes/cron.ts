import { requireCronSecret } from '../infra/auth.js';
import { json, route, type HttpRequest, type HttpResponseInit } from '../infra/http.js';
import { runTick } from '../services/tickService.js';

export async function tick(req: HttpRequest): Promise<HttpResponseInit> {
  const denied = requireCronSecret(req);
  if (denied) return denied;
  return json(200, await runTick());
}

route('POST', 'cron/tick', tick);
