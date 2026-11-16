import type { BookingEntry, SlotDoc } from './types.js';

export type HistoryOutcome =
  | 'PLAYED'
  | 'NOT_PROMOTED'
  | 'WITHDREW'
  | 'REMOVED'
  | 'SLOT_CANCELLED';

/**
 * What became of one booking entry.
 *
 * The order of these tests is the whole content of this function, because the
 * cases overlap. A player who withdrew from a slot that was cancelled a week
 * later reads as "withdrew": that is the truthful record of what they did, and
 * reporting the cancellation would credit them with a session they had already
 * left. Removal is the same case seen from the admin's side.
 *
 * Only the third test consults the slot at all, and it treats CANCELLED and
 * UNDER_STRENGTH as the same case: the tick (see tickService.terminalStatusFor)
 * turns an UNDER_STRENGTH slot into CANCELLED when it closes it, precisely
 * because a slot still short of players when it ends is one that never
 * reached strength and at which nobody played. A past UNDER_STRENGTH slot is
 * therefore not a neutral pre-tick state the way OPEN and ALLOCATED are — it
 * is a cancellation the tick simply hasn't recorded yet, so history reports it
 * as one. OPEN and ALLOCATED carry no such implication and are read from the
 * booking's own status, exactly as a COMPLETED slot would be.
 */
export function outcomeOf(
  slot: Pick<SlotDoc, 'status'>,
  booking: Pick<BookingEntry, 'status'>,
): HistoryOutcome {
  if (booking.status === 'WITHDRAWN') return 'WITHDREW';
  if (booking.status === 'REMOVED') return 'REMOVED';
  if (slot.status === 'CANCELLED' || slot.status === 'UNDER_STRENGTH') return 'SLOT_CANCELLED';
  if (booking.status === 'CONFIRMED') return 'PLAYED';
  return 'NOT_PROMOTED';
}
