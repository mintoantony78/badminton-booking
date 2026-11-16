import { db, fromSqlTime, run, select, toSqlTime, type Queryable } from './db.js';
import type { PlayerDoc, PlayerStatus } from '../domain/types.js';

interface PlayerRow {
  id: string;
  email: string;
  name: string;
  phone: string | null;
  player_rank: number | null;
  category_id: string | null;
  status: PlayerStatus;
  is_admin: number;
  created_at: string;
  approved_at: string | null;
  approved_by: string | null;
}

const COLUMNS = 'id, email, name, phone, player_rank, category_id, status, is_admin, created_at, approved_at, approved_by';

function toPlayer(row: PlayerRow): PlayerDoc {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    ...(row.phone !== null ? { phone: row.phone } : {}),
    rank: row.player_rank,
    categoryId: row.category_id,
    status: row.status,
    isAdmin: row.is_admin === 1,
    createdAt: fromSqlTime(row.created_at),
    ...(row.approved_at !== null ? { approvedAt: fromSqlTime(row.approved_at) } : {}),
    ...(row.approved_by !== null ? { approvedBy: row.approved_by } : {}),
  };
}

function values(p: PlayerDoc): unknown[] {
  return [
    p.id, p.email, p.name, p.phone ?? null, p.rank, p.categoryId, p.status, p.isAdmin ? 1 : 0,
    toSqlTime(p.createdAt), toSqlTime(p.approvedAt), p.approvedBy ?? null,
  ];
}

export async function getPlayer(id: string, q: Queryable = db()): Promise<PlayerDoc | null> {
  const rows = await select<PlayerRow>(`SELECT ${COLUMNS} FROM players WHERE id = ?`, [id], q);
  return rows[0] ? toPlayer(rows[0]) : null;
}

export async function getPlayerByEmail(email: string, q: Queryable = db()): Promise<PlayerDoc | null> {
  const rows = await select<PlayerRow>(
    `SELECT ${COLUMNS} FROM players WHERE email = ?`, [email.trim().toLowerCase()], q,
  );
  return rows[0] ? toPlayer(rows[0]) : null;
}

export async function loadPlayers(ids: string[], q: Queryable = db()): Promise<Map<string, PlayerDoc>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await select<PlayerRow>(`SELECT ${COLUMNS} FROM players WHERE id IN (?)`, [unique], q);
  return new Map(rows.map((r) => [r.id, toPlayer(r)]));
}

export async function listPlayers(status?: string): Promise<PlayerDoc[]> {
  const rows = status
    ? await select<PlayerRow>(`SELECT ${COLUMNS} FROM players WHERE status = ? ORDER BY created_at ASC`, [status])
    : await select<PlayerRow>(`SELECT ${COLUMNS} FROM players`);
  return rows.map(toPlayer);
}

export async function allPlayerIds(): Promise<string[]> {
  return (await select<{ id: string }>('SELECT id FROM players')).map((r) => r.id);
}

export async function adminEmails(): Promise<string[]> {
  const rows = await select<{ email: string }>(
    "SELECT email FROM players WHERE is_admin = 1 AND status = 'APPROVED'",
  );
  return rows.map((r) => r.email);
}

/** Throws ER_DUP_ENTRY (see isDuplicateKey) when the email is already registered. */
export async function insertPlayer(p: PlayerDoc, q: Queryable = db()): Promise<void> {
  await run(`INSERT INTO players (${COLUMNS}) VALUES (?)`, [values(p)], q);
}

/** Everything but id, email and createdAt, which never change after registration. */
export async function savePlayer(p: PlayerDoc, q: Queryable = db()): Promise<void> {
  await run(
    `UPDATE players SET name = ?, phone = ?, player_rank = ?, category_id = ?, status = ?, is_admin = ?,
       approved_at = ?, approved_by = ? WHERE id = ?`,
    [p.name, p.phone ?? null, p.rank, p.categoryId, p.status, p.isAdmin ? 1 : 0,
      toSqlTime(p.approvedAt), p.approvedBy ?? null, p.id],
    q,
  );
}

/** For the seed and ops scripts: insert, or overwrite every field of the same id. */
export async function upsertPlayer(p: PlayerDoc, q: Queryable = db()): Promise<void> {
  await run(
    `INSERT INTO players (${COLUMNS}) VALUES (?) ON DUPLICATE KEY UPDATE
       email = VALUES(email), name = VALUES(name), phone = VALUES(phone), player_rank = VALUES(player_rank),
       category_id = VALUES(category_id), status = VALUES(status), is_admin = VALUES(is_admin),
       created_at = VALUES(created_at), approved_at = VALUES(approved_at), approved_by = VALUES(approved_by)`,
    [values(p)],
    q,
  );
}

export async function deletePlayerRow(id: string): Promise<void> {
  await run('DELETE FROM players WHERE id = ?', [id]);
}
