import { requireApproved } from '../infra/auth.js';
import { json, problem, route, type HttpRequest, type HttpResponseInit } from '../infra/http.js';
import { bookSlot, withdrawFromSlot } from '../services/slotService.js';
import { ConflictExhausted } from '../infra/db.js';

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

route('POST', 'slots/:id/book', book);
route('DELETE', 'slots/:id/booking', withdraw);
