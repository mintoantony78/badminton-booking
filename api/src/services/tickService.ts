import { containers, readSlot, withEtagRetry, writeSlot } from '../infra/cosmos.js';
import { dispatchOutbox, queueEmail } from '../infra/email.js';
import { cutoffAt } from '../domain/rules.js';
import { isLive } from '../domain/booking.js';
import { mutateSlot, loadPlayers } from './slotService.js';
import { adminEmails } from './playerService.js';
import type { SlotDoc } from '../domain/types.js';

/** OPEN slots whose cutoff has passed but which have not been allocated yet. */
export async function dueForCutoff(now: Date): Promise<SlotDoc[]> {
  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: 'SELECT * FROM c WHERE c.status = "OPEN" AND c.endsAt >= @now',
    parameters: [{ name: '@now', value: now.toISOString() }],
  }).fetchAll();

  return resources.filter((slot) => now.getTime() >= new Date(cutoffAt(slot)).getTime());
}

export async function finishedSlots(now: Date): Promise<SlotDoc[]> {
  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: 'SELECT * FROM c WHERE c.endsAt < @now AND c.status NOT IN ("COMPLETED", "CANCELLED")',
    parameters: [{ name: '@now', value: now.toISOString() }],
  }).fetchAll();
  return resources;
}

/**
 * An UNDER_STRENGTH slot the admin never answered is cancelled, not completed —
 * the session did not happen and the record should say so.
 */
export function terminalStatusFor(slot: SlotDoc): 'COMPLETED' | 'CANCELLED' {
  return slot.status === 'UNDER_STRENGTH' ? 'CANCELLED' : 'COMPLETED';
}

/**
 * Close one finished slot under If-Match, deciding its terminal status from a
 * FRESH read rather than the (possibly stale) row `finishedSlots` returned —
 * an admin may have edited it, or a concurrent/replayed tick may already have
 * closed it, between that query and this write.
 *
 * If the fresh doc is already COMPLETED or CANCELLED, this is a no-op: no
 * write, no email. That's what makes a duplicated or overlapping tick run
 * harmless rather than merely idempotent-in-theory.
 */
async function closeSlot(
  slotId: string,
): Promise<{ slot: SlotDoc; status: 'COMPLETED' | 'CANCELLED' } | { error: string }> {
  let closedStatus: 'COMPLETED' | 'CANCELLED' | null = null;

  const written = await withEtagRetry<SlotDoc>(
    async () => {
      const doc = await readSlot(slotId);
      return doc ? { doc } : null;
    },
    (doc) => {
      if (doc.status === 'COMPLETED' || doc.status === 'CANCELLED') {
        return { error: 'already closed' };
      }
      const status = terminalStatusFor(doc);
      closedStatus = status;
      return { ...doc, status };
    },
    (doc, etag) => writeSlot(doc, etag),
  );

  if ('error' in written) {
    return written.error === 'not found' ? { error: 'slot not found' } : written;
  }
  // closedStatus is always assigned by the same mutate call that produced a
  // non-error `written`, so this is never actually null — kept only to
  // narrow the type below.
  return { slot: written.doc, status: closedStatus ?? terminalStatusFor(written.doc) };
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
      const result = await mutateSlot(slot.id, (s) => ({ slot: s }), {}, now);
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

  return { finalised, completed, cancelled, sent, failed, slotErrors };
}
