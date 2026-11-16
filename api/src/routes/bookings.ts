import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { requireApproved } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import { bookSlot, withdrawFromSlot } from '../services/slotService.js';
import { ConflictExhausted } from '../infra/cosmos.js';

export async function book(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireApproved(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  try {
    const result = await bookSlot(req.params.id ?? '', who, new Date());
    if ('error' in result) return problem(409, result.error);
    return json(201, result);
  } catch (error) {
    if (error instanceof ConflictExhausted) return problem(409, error.message);
    throw error;
  }
}

export async function withdraw(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireApproved(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  try {
    const result = await withdrawFromSlot(req.params.id ?? '', who, new Date());
    if ('error' in result) return problem(409, result.error);
    return json(200, result);
  } catch (error) {
    if (error instanceof ConflictExhausted) return problem(409, error.message);
    throw error;
  }
}

app.http('bookSlot', { methods: ['POST'], route: 'slots/{id}/book', authLevel: 'anonymous', handler: book });
app.http('withdrawBooking', { methods: ['DELETE'], route: 'slots/{id}/booking', authLevel: 'anonymous', handler: withdraw });
