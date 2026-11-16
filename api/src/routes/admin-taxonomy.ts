import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { containers } from '../infra/cosmos.js';
import { requireAdmin } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import type { CategoryDoc, PlayerDoc, SlotDoc, VenueDoc } from '../domain/types.js';

export async function listCategories(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;
  const { resources } = await containers.categories.items
    .query<CategoryDoc>({ query: 'SELECT * FROM c ORDER BY c.sortOrder ASC' }).fetchAll();
  return json(200, { categories: resources });
}

export async function upsertCategory(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const body = (await req.json().catch(() => null)) as
    { id?: string; name?: string; sortOrder?: number } | null;
  if (!body?.name?.trim()) return problem(400, 'name is required');

  const doc: CategoryDoc = {
    id: body.id ?? `cat_${crypto.randomUUID()}`,
    name: body.name.trim(),
    sortOrder: body.sortOrder ?? 0,
  };
  await containers.categories.items.upsert(doc);
  return json(200, { category: doc });
}

export async function deleteCategory(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const id = req.params.id ?? '';
  const { resources } = await containers.players.items.query<PlayerDoc>({
    query: 'SELECT TOP 1 c.id FROM c WHERE c.categoryId = @id',
    parameters: [{ name: '@id', value: id }],
  }).fetchAll();
  if (resources.length > 0) {
    return problem(409, 'this category is in use — reassign those players first');
  }

  await containers.categories.item(id, id).delete();
  return json(200, { deleted: id });
}

export async function listVenues(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;
  const { resources } = await containers.venues.items
    .query<VenueDoc>({ query: 'SELECT * FROM c ORDER BY c.name ASC' }).fetchAll();
  return json(200, { venues: resources });
}

export async function upsertVenue(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const body = (await req.json().catch(() => null)) as
    { id?: string; name?: string; address?: string; defaultCourtCount?: number } | null;
  if (!body?.name?.trim()) return problem(400, 'name is required');

  const doc: VenueDoc = {
    id: body.id ?? `venue_${crypto.randomUUID()}`,
    name: body.name.trim(),
    ...(body.address ? { address: body.address } : {}),
    defaultCourtCount: body.defaultCourtCount ?? 1,
  };
  await containers.venues.items.upsert(doc);
  return json(200, { venue: doc });
}

export async function deleteVenue(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const id = req.params.id ?? '';
  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: 'SELECT TOP 1 c.id FROM c WHERE c.venueId = @id AND c.endsAt >= @now AND c.status != "CANCELLED"',
    parameters: [{ name: '@id', value: id }, { name: '@now', value: new Date().toISOString() }],
  }).fetchAll();
  if (resources.length > 0) {
    return problem(409, 'this venue has future slots — cancel them first');
  }

  await containers.venues.item(id, id).delete();
  return json(200, { deleted: id });
}

app.http('listCategories', { methods: ['GET'], route: 'manage/categories', authLevel: 'anonymous', handler: listCategories });
app.http('upsertCategory', { methods: ['POST'], route: 'manage/categories', authLevel: 'anonymous', handler: upsertCategory });
app.http('deleteCategory', { methods: ['DELETE'], route: 'manage/categories/{id}', authLevel: 'anonymous', handler: deleteCategory });
app.http('listVenues', { methods: ['GET'], route: 'manage/venues', authLevel: 'anonymous', handler: listVenues });
app.http('upsertVenue', { methods: ['POST'], route: 'manage/venues', authLevel: 'anonymous', handler: upsertVenue });
app.http('deleteVenue', { methods: ['DELETE'], route: 'manage/venues/{id}', authLevel: 'anonymous', handler: deleteVenue });
