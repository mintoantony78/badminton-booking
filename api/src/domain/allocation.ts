import type { AllocConfig, AllocCourt, AllocPlayer, AllocResult } from './types.js';

const INF = Number.POSITIVE_INFINITY;

/** Total order: rank, then booking time, then id. Makes allocation deterministic. */
export function comparePlayers(a: AllocPlayer, b: AllocPlayer): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.bookedAt !== b.bookedAt) return a.bookedAt < b.bookedAt ? -1 : 1;
  return a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0;
}

/**
 * Choose k contiguous group sizes over ascending `ranks` that minimise the sum of
 * each group's (max - min), breaking ties toward balanced sizes.
 *
 * Contiguity loses nothing: re-splitting two interleaved groups at their sorted
 * midpoint never increases the sum of ranges, and the swap preserves group sizes,
 * so the size constraints survive the exchange. The optimum is therefore always
 * reachable by choosing cut points alone.
 *
 * Returns null when no legal partition exists.
 */
export function partition(
  ranks: number[],
  k: number,
  minSize: number,
  maxSize: number,
): number[] | null {
  const n = ranks.length;

  // spread[j][i] = best total spread for the first i players in j groups.
  const spread: number[][] = Array.from({ length: k + 1 }, () => new Array<number>(n + 1).fill(INF));
  const imbalance: number[][] = Array.from({ length: k + 1 }, () => new Array<number>(n + 1).fill(INF));
  const from: number[][] = Array.from({ length: k + 1 }, () => new Array<number>(n + 1).fill(-1));
  spread[0]![0] = 0;
  imbalance[0]![0] = 0;

  for (let j = 1; j <= k; j++) {
    for (let i = 1; i <= n; i++) {
      for (let size = minSize; size <= Math.min(maxSize, i); size++) {
        const p = i - size;
        const prevSpread = spread[j - 1]![p]!;
        if (prevSpread === INF) continue;
        const candidateSpread = prevSpread + (ranks[i - 1]! - ranks[p]!);
        // (size - n/k)^2 scaled by k^2, computed in exact integer arithmetic so
        // ties are decided by the brief's rule rather than by float rounding.
        const candidateImbalance = imbalance[j - 1]![p]! + (size * k - n) ** 2;
        const bestSpread = spread[j]![i]!;
        const better =
          candidateSpread < bestSpread ||
          (candidateSpread === bestSpread && candidateImbalance < imbalance[j]![i]!);
        if (better) {
          spread[j]![i] = candidateSpread;
          imbalance[j]![i] = candidateImbalance;
          from[j]![i] = p;
        }
      }
    }
  }

  if (spread[k]![n] === INF) return null;

  const sizes: number[] = [];
  let i = n;
  for (let j = k; j >= 1; j--) {
    const p = from[j]![i]!;
    sizes.unshift(i - p);
    i = p;
  }
  return sizes;
}

function buildCourts(sorted: AllocPlayer[], sizes: number[]): { courts: AllocCourt[]; totalSpread: number } {
  const courts: AllocCourt[] = [];
  let start = 0;
  let totalSpread = 0;
  for (const [index, size] of sizes.entries()) {
    const group = sorted.slice(start, start + size);
    courts.push({ court: index + 1, playerIds: group.map((p) => p.playerId) });
    totalSpread += group[group.length - 1]!.rank - group[0]!.rank;
    start += size;
  }
  return { courts, totalSpread };
}

export const MAX_PINS_ERROR = 'that court would hold more players than the maximum allows';

/**
 * Seat players when at least one is pinned. Returns null when the pins cannot be
 * honoured with this many courts — the caller then drops a court and retries.
 */
function seatWithPins(
  sorted: AllocPlayer[],
  sizes: number[],
  minSize: number,
  maxAllowed: number,
): { courts: AllocCourt[]; totalSpread: number } | null {
  const k = sizes.length;
  const working = [...sizes];
  const pinnedIds: string[][] = Array.from({ length: k }, () => []);

  for (const p of sorted) {
    // A pin naming a court that no longer exists is dropped, not honoured.
    if (p.pinnedCourt !== undefined && p.pinnedCourt >= 1 && p.pinnedCourt <= k) {
      pinnedIds[p.pinnedCourt - 1]!.push(p.playerId);
    }
  }

  for (const ids of pinnedIds) {
    if (ids.length > maxAllowed) return null;
  }

  // Grow courts that hold more pins than their target size, shrinking the largest
  // court that can spare a seat. Bounded by the total number of players.
  for (let guard = 0; guard <= sorted.length; guard++) {
    const short = working.findIndex((size, i) => size < pinnedIds[i]!.length);
    if (short === -1) break;
    let donor = -1;
    for (let i = 0; i < k; i++) {
      if (i === short) continue;
      if (working[i]! <= minSize || working[i]! <= pinnedIds[i]!.length) continue;
      if (donor === -1 || working[i]! > working[donor]!) donor = i;
    }
    if (donor === -1) return null;
    working[donor]!--;
    working[short]!++;
    if (working[short]! > maxAllowed) return null;
  }

  const pinnedSet = new Set(pinnedIds.flat());
  const unpinned = sorted.filter((p) => !pinnedSet.has(p.playerId));
  const byId = new Map(sorted.map((p) => [p.playerId, p]));

  const courts: AllocCourt[] = [];
  let cursor = 0;
  for (let i = 0; i < k; i++) {
    const seats = working[i]! - pinnedIds[i]!.length;
    const fillers = unpinned.slice(cursor, cursor + seats);
    cursor += seats;
    const members = [...pinnedIds[i]!, ...fillers.map((p) => p.playerId)]
      .map((id) => byId.get(id)!)
      .sort(comparePlayers);
    courts.push({ court: i + 1, playerIds: members.map((p) => p.playerId) });
  }
  if (cursor !== unpinned.length) return null;

  const totalSpread = courts.reduce((sum, court) => {
    const ranks = court.playerIds.map((id) => byId.get(id)!.rank);
    return sum + (Math.max(...ranks) - Math.min(...ranks));
  }, 0);

  return { courts, totalSpread };
}

export function allocate(players: AllocPlayer[], config: AllocConfig): AllocResult {
  const { courtCount, maxPerCourt, minPerCourt, ignoreMinimum } = config;
  const n = players.length;
  const underStrengthResult: AllocResult = {
    courts: [], released: courtCount, underStrength: true, totalSpread: 0,
  };

  if (n === 0) return underStrengthResult;

  const minSize = ignoreMinimum ? 1 : minPerCourt;
  const startingCourts = ignoreMinimum ? 1 : Math.min(courtCount, Math.floor(n / minPerCourt));
  if (startingCourts === 0) return underStrengthResult;

  const sorted = [...players].sort(comparePlayers);
  const hasPins = sorted.some((p) => p.pinnedCourt !== undefined);

  // Drop a court and retry when pins make an arrangement infeasible. Terminates:
  // one court always fits everyone, since maxAllowed grows to n.
  for (let courtsOpen = startingCourts; courtsOpen >= 1; courtsOpen--) {
    const maxAllowed = Math.max(maxPerCourt, Math.ceil(n / courtsOpen));
    const sizes = partition(sorted.map((p) => p.rank), courtsOpen, minSize, maxAllowed);
    if (sizes === null) continue;

    const seated = hasPins
      ? seatWithPins(sorted, sizes, minSize, maxAllowed)
      : buildCourts(sorted, sizes);
    if (seated === null) continue;

    return {
      courts: seated.courts,
      released: courtCount - courtsOpen,
      underStrength: false,
      totalSpread: seated.totalSpread,
    };
  }

  return underStrengthResult;
}
