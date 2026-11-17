import { toSqlTime, transaction } from '../infra/db.js';
import { findSlots, readSlot, writeSlot } from '../infra/slots.js';
import { dispatchOutbox, queueEmail } from '../infra/email.js';
import { cutoffAt } from '../domain/rules.js';
import { loadBookingRules } from '../infra/settings.js';
import { isLive } from '../domain/booking.js';
import { mutateSlot, loadPlayers } from './slotService.js';
import { adminEmails, sweepExpiredAuth } from './playerService.js';
import type { SlotDoc } from '../domain/types.js';

/** OPEN slots whose cutoff (Admin → Settings) has passed but which have not been settled yet. */
export async function dueForCutoff(now: Date): Promise<SlotDoc[]> {
  const rules = await loadBookingRules();
  const open = await findSlots("s.status = 'OPEN' AND s.ends_at >= ?", [toSqlTime(now.toISOString())]);
  return open.filter((slot) => now.getTime() >= new Date(cutoffAt(slot, rules)).getTime());
}

export async function finishedSlots(now: Date): Promise<SlotDoc[]> {
  return findSlots(
    "s.ends_at < ? AND s.status NOT IN ('COMPLETED', 'CANCELLED')",
    [toSqlTime(now.toISOString())],
  );
}

/**
 * An UNDER_STRENGTH slot the admin never answered is cancelled, not completed —
 * the session did not happen and the record should say so.
 */
export function terminalStatusFor(slot: SlotDoc): 'COMPLETED' | 'CANCELLED' {
  return slot.status === 'UNDER_STRENGTH' ? 'CANCELLED' : 'COMPLETED';
}

/**
 * Close one finished slot, deciding its terminal status from a FRESH, locked
 * read rather than the (possibly stale) row `finishedSlots` returned — an
 * admin may have edited it, or a concurrent/replayed tick may already have
 * closed it, between that query and this write.
 *
 * If the fresh row is already COMPLETED or CANCELLED, this is a no-op: no
 * write, no email. That's what makes a duplicated or overlapping tick run
 * harmless rather than merely idempotent-in-theory.
 */
async function closeSlot(
  slotId: string,
): Promise<{ slot: SlotDoc; status: 'COMPLETED' | 'CANCELLED' } | { error: string }> {
  return transaction(async (conn) => {
    const doc = await readSlot(slotId, conn, true);
    if (!doc) return { error: 'slot not found' };
    if (doc.status === 'COMPLETED' || doc.status === 'CANCELLED') return { error: 'already closed' };

    const status = terminalStatusFor(doc);
    const slot = { ...doc, status };
    await writeSlot(slot, conn);
    return { slot, status };
  });
}

export async function runTick(now: Date = new Date()): Promise<{
  finalised: number; completed: number; cancelled: number; sent: number; failed: number;
  slotErrors: number;
}> {
  let finalised = 0;
  let completed = 0;
  let cancelled = 0;
  let slotErrors = 0;

  // 1. Finalise everything past its cutoff. mutateSlot's reconcile allocates,
  //    releases courts, and queues the resulting emails. A single slot's
  //    failure must not stop the rest, or an earlier iteration's already-
  //    queued emails would never reach dispatchOutbox in step 3.
  for (const slot of await dueForCutoff(now)) {
    try {
      const result = await mutateSlot(slot.id, (s) => ({ slot: s }), { finalise: true }, now);
      if (!('error' in result)) finalised++;
    } catch (error) {
      console.error(`tick: failed to finalise slot ${slot.id}`, error);
      slotErrors++;
    }
  }

  // 2. Close out finished slots.
  const admins = await adminEmails();
  for (const slot of await finishedSlots(now)) {
    try {
      const result = await closeSlot(slot.id);
      if ('error' in result) continue; // already closed by a concurrent tick, or gone

      const { slot: closed, status } = result;
      if (status === 'CANCELLED') {
        cancelled++;
        const players = await loadPlayers(closed.bookings.map((b) => b.playerId));
        const reason = 'Too few players signed up and the club admin did not respond in time.';
        for (const booking of closed.bookings) {
          if (!isLive(booking)) continue;
          const player = players.get(booking.playerId);
          if (player) {
            await queueEmail(player.email, 'SLOT_CANCELLED', {
              venueName: closed.venueName, startsAt: closed.startsAt, reason,
            });
          }
        }
        for (const admin of admins) {
          await queueEmail(admin, 'SLOT_CANCELLED', {
            venueName: closed.venueName, startsAt: closed.startsAt, reason,
          });
        }
      } else {
        completed++;
      }
    } catch (error) {
      console.error(`tick: failed to close slot ${slot.id}`, error);
      slotErrors++;
    }
  }

  // 3. Deliver whatever is waiting, including anything queued above. Runs
  //    regardless of any per-slot errors above, so nothing already committed
  //    is stranded in the outbox.
  const { sent, failed } = await dispatchOutbox();

  // 4. Housekeeping: expired sign-in tokens and rate-limit buckets. Cosmos
  //    did this with a TTL; MySQL needs telling.
  await sweepExpiredAuth(now);

  return { finalised, completed, cancelled, sent, failed, slotErrors };
}
