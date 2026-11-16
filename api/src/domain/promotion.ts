import { allocate } from './allocation.js';
import type { AllocConfig, AllocPlayer } from './types.js';

/**
 * Choose which waitlisted players fill the free seats, in order.
 *
 * Scores every candidate by the total rank spread the roster would have with them
 * added, and takes the lowest. Re-scores after each promotion, because promoting
 * one candidate changes which of the rest fits best. Ties go to the earliest
 * booking, then the lowest id, so the result is deterministic.
 */
export function choosePromotions(
  confirmed: AllocPlayer[],
  waitlist: AllocPlayer[],
  capacity: number,
  config: AllocConfig,
): string[] {
  const roster = [...confirmed];
  const candidates = [...waitlist];
  const promoted: string[] = [];

  while (roster.length < capacity && candidates.length > 0) {
    let bestIndex = -1;
    let bestSpread = Number.POSITIVE_INFINITY;

    for (const [index, candidate] of candidates.entries()) {
      const { totalSpread, underStrength } = allocate([...roster, candidate], config);
      // A roster still below the minimum has no courts and so no spread to compare.
      // Scoring it as the worst possible keeps every candidate comparable, and the
      // bestIndex === -1 check below still guarantees somebody is chosen.
      const score = underStrength ? Number.MAX_SAFE_INTEGER : totalSpread;
      const better =
        score < bestSpread ||
        (score === bestSpread &&
          bestIndex !== -1 &&
          compareByQueue(candidate, candidates[bestIndex]!) < 0);
      if (bestIndex === -1 || better) {
        bestIndex = index;
        bestSpread = score;
      }
    }

    const [winner] = candidates.splice(bestIndex, 1);
    roster.push(winner!);
    promoted.push(winner!.playerId);
  }

  return promoted;
}

/** Queue order for tie-breaking: earliest booking, then id. Rank is irrelevant here. */
function compareByQueue(a: AllocPlayer, b: AllocPlayer): number {
  if (a.bookedAt !== b.bookedAt) return a.bookedAt < b.bookedAt ? -1 : 1;
  return a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0;
}
