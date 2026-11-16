import { db, fromSqlTime, isDuplicateKey, run, select, toSqlTime, transaction, type Queryable } from '../infra/db.js';
import { findSlots, HAS_PLAYER } from '../infra/slots.js';
import { londonMidnight } from '../domain/week.js';
import type { PeriodsResult } from '../domain/billing.js';
import type { AccountLine, PaymentMethod, RatePeriod, SlotDoc } from '../domain/types.js';

export { allPlayerIds } from '../infra/players.js';

interface PeriodRow {
  id: string;
  date_from: string;
  date_to: string | null;
  pence_per_hour: number;
  note: string;
}

const toPeriod = (r: PeriodRow): RatePeriod => ({
  id: r.id, from: r.date_from, to: r.date_to, pencePerHour: r.pence_per_hour, note: r.note,
});

export async function loadPeriods(q: Queryable = db()): Promise<RatePeriod[]> {
  const rows = await select<PeriodRow>('SELECT * FROM rate_periods ORDER BY date_from ASC', [], q);
  return rows.map(toPeriod);
}

/** Replace every stored period with `periods`. For changePeriods and the seed. */
export async function writePeriods(periods: RatePeriod[], adminId: string | null, now: Date, q: Queryable): Promise<void> {
  await run(
    'INSERT INTO settings (name, updated_by, updated_at) VALUES (\'rates\', ?, ?) ON DUPLICATE KEY UPDATE updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)',
    [adminId, toSqlTime(now.toISOString())],
    q,
  );
  await run('DELETE FROM rate_periods', [], q);
  if (periods.length > 0) {
    await run(
      'INSERT INTO rate_periods (id, date_from, date_to, pence_per_hour, note) VALUES ?',
      [periods.map((p) => [p.id, p.from, p.to, p.pencePerHour, p.note])],
      q,
    );
  }
}

/**
 * Apply a rule from domain/billing.ts to the stored periods and write the
 * result. The `rates` settings row is locked first, so two admins saving at
 * once are serialised and the overlap check always runs against what is
 * really stored.
 */
export async function changePeriods(
  change: (periods: RatePeriod[]) => PeriodsResult,
  adminId: string,
  now: Date = new Date(),
): Promise<PeriodsResult> {
  return transaction(async (conn) => {
    await run("INSERT IGNORE INTO settings (name) VALUES ('rates')", [], conn);
    await select("SELECT name FROM settings WHERE name = 'rates' FOR UPDATE", [], conn);

    const result = change(await loadPeriods(conn));
    if ('error' in result) return result;
    await writePeriods(result.periods, adminId, now, conn);
    return { periods: result.periods };
  });
}

/**
 * Finished slots from London midnight on the billing start. One player's
 * statement narrows it to slots that player is on.
 */
export async function loadBillableSlots(start: string, now: Date, playerId?: string): Promise<SlotDoc[]> {
  const where = 's.starts_at >= ? AND s.ends_at < ?' + (playerId === undefined ? '' : ` AND ${HAS_PLAYER}`);
  return findSlots(where, [
    toSqlTime(londonMidnight(start).toISOString()),
    toSqlTime(now.toISOString()),
    ...(playerId === undefined ? [] : [playerId]),
  ]);
}

interface LineRow {
  id: string;
  player_id: string;
  kind: AccountLine['kind'];
  line_date: string;
  amount_pence: number;
  label: string | null;
  method: PaymentMethod | null;
  note: string;
  batch_id: string | null;
  created_by: string;
  created_at: string;
  updated_by: string | null;
  updated_at: string | null;
}

const toLine = (r: LineRow): AccountLine => ({
  id: r.id,
  playerId: r.player_id,
  kind: r.kind,
  date: r.line_date,
  amountPence: r.amount_pence,
  label: r.label,
  method: r.method,
  note: r.note,
  batchId: r.batch_id,
  createdBy: r.created_by,
  createdAt: fromSqlTime(r.created_at),
  updatedBy: r.updated_by,
  updatedAt: fromSqlTime(r.updated_at),
});

export async function loadLines(playerId?: string): Promise<AccountLine[]> {
  const rows = playerId === undefined
    ? await select<LineRow>('SELECT * FROM account_lines')
    : await select<LineRow>('SELECT * FROM account_lines WHERE player_id = ?', [playerId]);
  return rows.map(toLine);
}

export async function hasAccountLines(playerId: string): Promise<boolean> {
  const rows = await select('SELECT 1 FROM account_lines WHERE player_id = ? LIMIT 1', [playerId]);
  return rows.length > 0;
}

/**
 * 'exists' when a line with this id is already stored. A bulk item's id is
 * `${batchId}_${playerId}`, so that is how a resent submission recognises the
 * lines it wrote the first time (spec §7.3).
 */
export async function createLine(line: AccountLine): Promise<'created' | 'exists'> {
  try {
    await run(
      `INSERT INTO account_lines (id, player_id, kind, line_date, amount_pence, label, method, note, batch_id,
         created_by, created_at, updated_by, updated_at) VALUES (?)`,
      [[line.id, line.playerId, line.kind, line.date, line.amountPence, line.label, line.method, line.note,
        line.batchId, line.createdBy, toSqlTime(line.createdAt), line.updatedBy, toSqlTime(line.updatedAt)]],
    );
    return 'created';
  } catch (error) {
    if (isDuplicateKey(error)) return 'exists';
    throw error;
  }
}

/** Apply `change` to the stored line — locked, never a copy an admin loaded earlier. */
export async function updateLine(
  playerId: string,
  lineId: string,
  change: (line: AccountLine) => AccountLine | { error: string },
): Promise<{ line: AccountLine } | { error: string; notFound?: true }> {
  return transaction(async (conn) => {
    const [row] = await select<LineRow>(
      'SELECT * FROM account_lines WHERE id = ? AND player_id = ? FOR UPDATE', [lineId, playerId], conn,
    );
    if (!row) return { error: 'line not found', notFound: true as const };

    const next = change(toLine(row));
    if ('error' in next) return next;
    await run(
      `UPDATE account_lines SET line_date = ?, amount_pence = ?, label = ?, method = ?, note = ?,
         updated_by = ?, updated_at = ? WHERE id = ?`,
      [next.date, next.amountPence, next.label, next.method, next.note, next.updatedBy, toSqlTime(next.updatedAt), lineId],
      conn,
    );
    return { line: next };
  });
}

/** True if a line was deleted, false if there was none to delete. */
export async function removeLine(playerId: string, lineId: string): Promise<boolean> {
  return (await run('DELETE FROM account_lines WHERE id = ? AND player_id = ?', [lineId, playerId])) > 0;
}
