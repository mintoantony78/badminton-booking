import { db, nowSql, run, select, type Queryable } from './db.js';
import { DEFAULT_BOOKING_RULES, validateBookingRules, type BookingRules } from '../domain/bookingRules.js';

/**
 * The club's booking rules, as last saved under Admin → Settings — or the
 * long-standing defaults if nobody has saved any. A stored value that no
 * longer validates (an older or hand-edited row) is ignored in favour of the
 * defaults rather than letting the booking window break.
 */
export async function loadBookingRules(q: Queryable = db()): Promise<BookingRules> {
  const [row] = await select<{ value: unknown }>("SELECT value FROM app_settings WHERE name = 'booking'", [], q);
  if (!row) return DEFAULT_BOOKING_RULES;
  const value = typeof row.value === 'string' ? JSON.parse(row.value) as unknown : row.value;
  if (typeof value !== 'object' || value === null) return DEFAULT_BOOKING_RULES;
  const checked = validateBookingRules(value as Record<string, unknown>);
  return 'rules' in checked ? checked.rules : DEFAULT_BOOKING_RULES;
}

export async function saveBookingRules(rules: BookingRules, adminId: string): Promise<void> {
  await run(
    `INSERT INTO app_settings (name, value, updated_by, updated_at) VALUES ('booking', ?, ?, ?)
       ON DUPLICATE KEY UPDATE value = VALUES(value), updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)`,
    [JSON.stringify(rules), adminId, nowSql()],
  );
}

/** Who changed the booking rules last, and when — for the settings screen. */
export async function bookingRulesUpdated(): Promise<{ updatedBy: string | null; updatedAt: string | null }> {
  const [row] = await select<{ updated_by: string | null; updated_at: string | null }>(
    "SELECT updated_by, updated_at FROM app_settings WHERE name = 'booking'",
  );
  return { updatedBy: row?.updated_by ?? null, updatedAt: row?.updated_at ? `${row.updated_at.replace(' ', 'T')}Z` : null };
}
