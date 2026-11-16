import { run, select, toSqlTime } from '../infra/db.js';
import { requireAdmin } from '../infra/auth.js';
import { json, problem, route, type HttpRequest, type HttpResponseInit } from '../infra/http.js';
import { saveCategory, saveVenue, toCategory, toVenue, type CategoryRow, type VenueRow } from '../infra/taxonomy.js';
import type { CategoryDoc, VenueDoc } from '../domain/types.js';

export async function listCategories(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const rows = await select<CategoryRow>('SELECT * FROM categories ORDER BY sort_order ASC');
  return json(200, { categories: rows.map(toCategory) });
}

export async function upsertCategory(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const body = (await req.json().catch(() => null)) as
    { id?: string; name?: string; sortOrder?: number } | null;
  if (!body?.name?.trim()) return problem(400, 'name is required');

  const doc: CategoryDoc = {
    id: body.id ?? `cat_${crypto.randomUUID()}`,
    name: body.name.trim(),
    sortOrder: body.sortOrder ?? 0,
  };
  await saveCategory(doc);
  return json(200, { category: doc });
}

export async function deleteCategory(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const id = req.params.id ?? '';
  const inUse = await select('SELECT 1 FROM players WHERE category_id = ? LIMIT 1', [id]);
  if (inUse.length > 0) {
    return problem(409, 'this category is in use — reassign those players first');
  }

  await run('DELETE FROM categories WHERE id = ?', [id]);
  return json(200, { deleted: id });
}

export async function listVenues(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const rows = await select<VenueRow>('SELECT * FROM venues ORDER BY name ASC');
  return json(200, { venues: rows.map(toVenue) });
}

export async function upsertVenue(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const body = (await req.json().catch(() => null)) as
    { id?: string; name?: string; address?: string; defaultCourtCount?: number } | null;
  if (!body?.name?.trim()) return problem(400, 'name is required');

  const doc: VenueDoc = {
    id: body.id ?? `venue_${crypto.randomUUID()}`,
    name: body.name.trim(),
    ...(body.address ? { address: body.address } : {}),
    defaultCourtCount: body.defaultCourtCount ?? 1,
  };
  await saveVenue(doc);
  return json(200, { venue: doc });
}

export async function deleteVenue(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const id = req.params.id ?? '';
  const future = await select(
    "SELECT 1 FROM slots WHERE venue_id = ? AND ends_at >= ? AND status != 'CANCELLED' LIMIT 1",
    [id, toSqlTime(new Date().toISOString())],
  );
  if (future.length > 0) {
    return problem(409, 'this venue has future slots — cancel them first');
  }

  await run('DELETE FROM venues WHERE id = ?', [id]);
  return json(200, { deleted: id });
}

route('GET', 'manage/categories', listCategories);
route('POST', 'manage/categories', upsertCategory);
route('DELETE', 'manage/categories/:id', deleteCategory);
route('GET', 'manage/venues', listVenues);
route('POST', 'manage/venues', upsertVenue);
route('DELETE', 'manage/venues/:id', deleteVenue);
