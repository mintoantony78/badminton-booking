import { run, select } from './db.js';
import type { CategoryDoc, VenueDoc } from '../domain/types.js';

export interface CategoryRow { id: string; name: string; sort_order: number }
export interface VenueRow { id: string; name: string; address: string | null; default_court_count: number }

export const toCategory = (r: CategoryRow): CategoryDoc => ({ id: r.id, name: r.name, sortOrder: r.sort_order });
export const toVenue = (r: VenueRow): VenueDoc => ({
  id: r.id, name: r.name, ...(r.address !== null ? { address: r.address } : {}), defaultCourtCount: r.default_court_count,
});

export async function getCategory(id: string): Promise<CategoryDoc | null> {
  const [row] = await select<CategoryRow>('SELECT * FROM categories WHERE id = ?', [id]);
  return row ? toCategory(row) : null;
}

export async function getVenue(id: string): Promise<VenueDoc | null> {
  const [row] = await select<VenueRow>('SELECT * FROM venues WHERE id = ?', [id]);
  return row ? toVenue(row) : null;
}

export async function saveCategory(doc: CategoryDoc): Promise<void> {
  await run(
    'INSERT INTO categories (id, name, sort_order) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name), sort_order = VALUES(sort_order)',
    [doc.id, doc.name, doc.sortOrder],
  );
}

export async function saveVenue(doc: VenueDoc): Promise<void> {
  await run(
    `INSERT INTO venues (id, name, address, default_court_count) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE name = VALUES(name), address = VALUES(address), default_court_count = VALUES(default_court_count)`,
    [doc.id, doc.name, doc.address ?? null, doc.defaultCourtCount],
  );
}
