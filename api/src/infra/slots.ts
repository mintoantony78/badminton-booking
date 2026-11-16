import { db, fromSqlTime, run, select, toSqlTime, type Queryable } from './db.js';
import type { BookingEntry, BookingStatus, SlotDoc, SlotStatus } from '../domain/types.js';

/**
 * A slot and its bookings are one aggregate, exactly as in the domain layer:
 * every read returns the slot with its bookings in order, and every write
 * replaces the bookings wholesale. Writers lock the slot row first
 * (readSlot with forUpdate inside a transaction), so the bookings of one slot
 * are only ever changed by one request at a time.
 */

interface SlotRow {
  id: string;
  venue_id: string;
  venue_name: string;
  starts_at: string;
  ends_at: string;
  court_count: number;
  max_per_court: number;
  min_per_court: number;
  status: SlotStatus;
  allocated_at: string | null;
  courts_released: number;
  free: number;
}

interface BookingRow {
  slot_id: string;
  seq: number;
  player_id: string;
  booked_at: string;
  status: BookingStatus;
  court: number | null;
  pinned: number;
  withdrawn_at: string | null;
  removed_by: string | null;
  held: number;
}

const SLOT_COLUMNS = 's.id, s.venue_id, s.venue_name, s.starts_at, s.ends_at, s.court_count, s.max_per_court, '
  + 's.min_per_court, s.status, s.allocated_at, s.courts_released, s.free';

function toBooking(row: BookingRow): BookingEntry {
  return {
    playerId: row.player_id,
    bookedAt: fromSqlTime(row.booked_at),
    status: row.status,
    court: row.court,
    pinned: row.pinned === 1,
    withdrawnAt: fromSqlTime(row.withdrawn_at),
    removedBy: row.removed_by,
    ...(row.held === 1 ? { held: true } : {}),
  };
}

function toSlot(row: SlotRow, bookings: BookingEntry[]): SlotDoc {
  return {
    id: row.id,
    venueId: row.venue_id,
    venueName: row.venue_name,
    startsAt: fromSqlTime(row.starts_at),
    endsAt: fromSqlTime(row.ends_at),
    courtCount: row.court_count,
    maxPerCourt: row.max_per_court,
    minPerCourt: row.min_per_court,
    status: row.status,
    allocatedAt: fromSqlTime(row.allocated_at),
    courtsReleased: row.courts_released,
    bookings,
    free: row.free === 1,
  };
}

async function withBookings(rows: SlotRow[], q: Queryable): Promise<SlotDoc[]> {
  if (rows.length === 0) return [];
  const bookingRows = await select<BookingRow>(
    'SELECT * FROM bookings WHERE slot_id IN (?) ORDER BY slot_id, seq',
    [rows.map((r) => r.id)],
    q,
  );
  const bySlot = new Map<string, BookingEntry[]>();
  for (const b of bookingRows) {
    const list = bySlot.get(b.slot_id) ?? [];
    list.push(toBooking(b));
    bySlot.set(b.slot_id, list);
  }
  return rows.map((r) => toSlot(r, bySlot.get(r.id) ?? []));
}

/**
 * One slot, or null. With `forUpdate` (only meaningful on a transaction's
 * connection) the slot row stays locked until that transaction ends.
 */
export async function readSlot(id: string, q: Queryable = db(), forUpdate = false): Promise<SlotDoc | null> {
  const rows = await select<SlotRow>(
    `SELECT ${SLOT_COLUMNS} FROM slots s WHERE s.id = ?${forUpdate ? ' FOR UPDATE' : ''}`, [id], q,
  );
  const [slot] = await withBookings(rows, q);
  return slot ?? null;
}

/**
 * Slots matching a WHERE clause over the alias `s`, each with its bookings.
 * `where` is always a literal from the calling code; values go in `params`.
 */
export async function findSlots(
  where: string,
  params: unknown[] = [],
  orderBy = 's.starts_at ASC',
  q: Queryable = db(),
): Promise<SlotDoc[]> {
  const rows = await select<SlotRow>(`SELECT ${SLOT_COLUMNS} FROM slots s WHERE ${where} ORDER BY ${orderBy}`, params, q);
  return withBookings(rows, q);
}

/** The predicate findSlots callers use to narrow to slots one player is on. */
export const HAS_PLAYER = 'EXISTS (SELECT 1 FROM bookings b WHERE b.slot_id = s.id AND b.player_id = ?)';

function slotValues(slot: SlotDoc): unknown[] {
  return [
    slot.venueId, slot.venueName, toSqlTime(slot.startsAt), toSqlTime(slot.endsAt),
    slot.courtCount, slot.maxPerCourt, slot.minPerCourt, slot.status, toSqlTime(slot.allocatedAt),
    slot.courtsReleased, slot.free === true ? 1 : 0,
  ];
}

async function replaceBookings(slot: SlotDoc, q: Queryable): Promise<void> {
  await run('DELETE FROM bookings WHERE slot_id = ?', [slot.id], q);
  if (slot.bookings.length === 0) return;
  const rows = slot.bookings.map((b, seq) => [
    slot.id, seq, b.playerId, toSqlTime(b.bookedAt), b.status, b.court, b.pinned ? 1 : 0,
    toSqlTime(b.withdrawnAt), b.removedBy, b.held === true ? 1 : 0,
  ]);
  await run(
    'INSERT INTO bookings (slot_id, seq, player_id, booked_at, status, court, pinned, withdrawn_at, removed_by, held) VALUES ?',
    [rows],
    q,
  );
}

/** Throws ER_DUP_ENTRY when a slot with that id (same venue and start) already exists. */
export async function insertSlot(slot: SlotDoc, q: Queryable): Promise<void> {
  await run(
    `INSERT INTO slots (id, venue_id, venue_name, starts_at, ends_at, court_count, max_per_court, min_per_court,
       status, allocated_at, courts_released, free) VALUES (?, ?)`,
    [slot.id, slotValues(slot)],
    q,
  );
  await replaceBookings(slot, q);
}

/** Write a slot back. Call inside the transaction that locked it with readSlot(id, conn, true). */
export async function writeSlot(slot: SlotDoc, q: Queryable): Promise<void> {
  await run(
    `UPDATE slots SET venue_id = ?, venue_name = ?, starts_at = ?, ends_at = ?, court_count = ?, max_per_court = ?,
       min_per_court = ?, status = ?, allocated_at = ?, courts_released = ?, free = ? WHERE id = ?`,
    [...slotValues(slot), slot.id],
    q,
  );
  await replaceBookings(slot, q);
}

/** For the seed: create the slot, or overwrite it and all of its bookings. */
export async function upsertSlot(slot: SlotDoc, q: Queryable): Promise<void> {
  await run('DELETE FROM slots WHERE id = ?', [slot.id], q);
  await insertSlot(slot, q);
}
