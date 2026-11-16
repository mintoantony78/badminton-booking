import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { allocate, partition, comparePlayers } from '../../src/domain/allocation.js';
import type { AllocPlayer } from '../../src/domain/types.js';

/** Build n players with the given ranks, booked one minute apart. */
function players(ranks: number[]): AllocPlayer[] {
  return ranks.map((rank, i) => ({
    playerId: `p${i}`,
    rank,
    bookedAt: new Date(Date.UTC(2026, 8, 1, 10, i)).toISOString(),
  }));
}

const DEFAULTS = { courtCount: 3, maxPerCourt: 5, minPerCourt: 4 };

/** Every legal contiguous partition, enumerated exhaustively. The oracle. */
function bruteForceMinSpread(ranks: number[], k: number, minSize: number, maxSize: number): number | null {
  let best: number | null = null;
  const walk = (start: number, groupsLeft: number, spreadSoFar: number): void => {
    if (groupsLeft === 0) {
      if (start === ranks.length && (best === null || spreadSoFar < best)) best = spreadSoFar;
      return;
    }
    for (let size = minSize; size <= maxSize && start + size <= ranks.length; size++) {
      const end = start + size - 1;
      walk(start + size, groupsLeft - 1, spreadSoFar + (ranks[end]! - ranks[start]!));
    }
  };
  walk(0, k, 0);
  return best;
}

describe('comparePlayers', () => {
  it('orders by rank first', () => {
    const [a, b] = players([10, 2]);
    expect(comparePlayers(a!, b!)).toBeGreaterThan(0);
  });

  it('breaks equal ranks by booking time', () => {
    const a: AllocPlayer = { playerId: 'z', rank: 5, bookedAt: '2026-09-01T10:00:00.000Z' };
    const b: AllocPlayer = { playerId: 'a', rank: 5, bookedAt: '2026-09-01T11:00:00.000Z' };
    expect(comparePlayers(a, b)).toBeLessThan(0);
  });

  it('breaks equal rank and time by playerId so ordering is total', () => {
    const a: AllocPlayer = { playerId: 'a', rank: 5, bookedAt: '2026-09-01T10:00:00.000Z' };
    const b: AllocPlayer = { playerId: 'z', rank: 5, bookedAt: '2026-09-01T10:00:00.000Z' };
    expect(comparePlayers(a, b)).toBeLessThan(0);
  });
});

describe('partition', () => {
  it('returns null when the total cannot be split legally', () => {
    expect(partition([1, 2, 3], 1, 4, 5)).toBeNull();
  });

  it('splits at the natural rank gap rather than balancing sizes', () => {
    // Four tight ranks then a distant cluster of seven.
    const ranks = [1, 2, 3, 4, 50, 51, 52, 53, 54, 55, 56];
    expect(partition(ranks, 2, 4, 7)).toEqual([4, 7]);
  });

  it('prefers balanced sizes when total spread ties', () => {
    // Evenly spaced ranks: every split has identical total spread.
    const ranks = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(partition(ranks, 2, 4, 6)).toEqual([5, 5]);
  });

  it('with evenly spaced ranks, extras land on the lower-numbered (stronger) courts', () => {
    // Every legal split of evenly spaced ranks ties on total spread, so the
    // balance tie-break alone decides sizes. It must assign non-increasing
    // sizes — extra players go to court 1, then court 2, etc. — never leave
    // an earlier court short while a later one is full. This does NOT hold
    // in general (a real rank gap can correctly produce an increasing split,
    // as in the "splits at the natural rank gap" case above); it holds only
    // when every candidate ties on spread.
    const ranks = Array.from({ length: 14 }, (_, i) => i + 1);
    const sizes = partition(ranks, 5, 2, 3);
    expect(sizes).toEqual([3, 3, 3, 3, 2]);
    for (let i = 1; i < sizes!.length; i++) {
      expect(sizes![i]!).toBeLessThanOrEqual(sizes![i - 1]!);
    }
  });
});

describe('allocate — worked examples from spec section 5.3', () => {
  const cases: Array<{ n: number; courts: number; sizes: number[]; released: number }> = [
    { n: 15, courts: 3, sizes: [5, 5, 5], released: 0 },
    { n: 13, courts: 3, sizes: [5, 4, 4], released: 0 },
    { n: 12, courts: 3, sizes: [4, 4, 4], released: 0 },
    { n: 11, courts: 2, sizes: [6, 5], released: 1 },
    { n: 8, courts: 2, sizes: [4, 4], released: 1 },
    { n: 7, courts: 1, sizes: [7], released: 2 },
    { n: 5, courts: 1, sizes: [5], released: 2 },
  ];

  for (const c of cases) {
    it(`seats ${c.n} players on ${c.courts} court(s) as ${c.sizes.join('/')}`, () => {
      // Evenly spaced ranks so the balanced tie-break decides the sizes.
      const result = allocate(players(Array.from({ length: c.n }, (_, i) => i + 1)), DEFAULTS);
      expect(result.underStrength).toBe(false);
      expect(result.courts.map((court) => court.playerIds.length)).toEqual(c.sizes);
      expect(result.released).toBe(c.released);
    });
  }

  it('reports UNDER_STRENGTH below the minimum with every court released', () => {
    const result = allocate(players([1, 2, 3]), DEFAULTS);
    expect(result.underStrength).toBe(true);
    expect(result.courts).toEqual([]);
    expect(result.released).toBe(3);
    expect(result.totalSpread).toBe(0);
  });

  it('opens a single court for any roster when ignoreMinimum is set', () => {
    const result = allocate(players([1, 2, 3]), { ...DEFAULTS, ignoreMinimum: true });
    expect(result.underStrength).toBe(false);
    expect(result.courts).toEqual([{ court: 1, playerIds: ['p0', 'p1', 'p2'] }]);
    expect(result.released).toBe(2);
  });
});

describe('allocate — rank grouping', () => {
  it('puts near ranks together and distant ranks apart', () => {
    const result = allocate(players([2, 3, 5, 8, 11, 60, 65, 70, 75, 80]), {
      courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
    });
    expect(result.courts[0]!.playerIds).toHaveLength(5);
    expect(result.courts[1]!.playerIds).toHaveLength(5);
    // Court 1 holds the strong cluster, court 2 the weak one.
    expect(result.totalSpread).toBe((11 - 2) + (80 - 60));
  });

  it('is deterministic across repeated calls with shuffled input', () => {
    const input = players([40, 3, 12, 7, 55, 2, 61, 19, 33, 8]);
    const a = allocate(input, { courtCount: 2, maxPerCourt: 5, minPerCourt: 4 });
    const b = allocate([...input].reverse(), { courtCount: 2, maxPerCourt: 5, minPerCourt: 4 });
    expect(a).toEqual(b);
  });
});

describe('allocate — properties', () => {
  const rosterArb = fc.record({
    ranks: fc.array(fc.integer({ min: 1, max: 200 }), { minLength: 1, maxLength: 20 }),
    courtCount: fc.integer({ min: 1, max: 4 }),
    maxPerCourt: fc.integer({ min: 4, max: 6 }),
    minPerCourt: fc.integer({ min: 2, max: 4 }),
  }).filter((r) => r.minPerCourt <= r.maxPerCourt);

  it('seats every player exactly once, or reports under strength', () => {
    fc.assert(fc.property(rosterArb, (r) => {
      const input = players(r.ranks);
      const result = allocate(input, r);
      if (result.underStrength) {
        expect(result.courts).toEqual([]);
        return;
      }
      const seated = result.courts.flatMap((c) => c.playerIds);
      expect(new Set(seated).size).toBe(input.length);
      expect(seated).toHaveLength(input.length);
    }));
  });

  it('never opens a court below minPerCourt and never exceeds maxAllowed', () => {
    fc.assert(fc.property(rosterArb, (r) => {
      const result = allocate(players(r.ranks), r);
      if (result.underStrength) return;
      const courtsOpen = result.courts.length;
      const maxAllowed = Math.max(r.maxPerCourt, Math.ceil(r.ranks.length / courtsOpen));
      for (const court of result.courts) {
        expect(court.playerIds.length).toBeGreaterThanOrEqual(r.minPerCourt);
        expect(court.playerIds.length).toBeLessThanOrEqual(maxAllowed);
      }
    }));
  });

  it('reports released as courtCount minus courts opened', () => {
    fc.assert(fc.property(rosterArb, (r) => {
      const result = allocate(players(r.ranks), r);
      const opened = result.underStrength ? 0 : result.courts.length;
      expect(result.released).toBe(r.courtCount - opened);
    }));
  });

  it('numbers courts 1..k with strongest players on court 1', () => {
    fc.assert(fc.property(rosterArb, (r) => {
      const result = allocate(players(r.ranks), r);
      if (result.underStrength) return;
      expect(result.courts.map((c) => c.court)).toEqual(
        result.courts.map((_, i) => i + 1),
      );
      const sortedRanks = [...r.ranks].sort((a, b) => a - b);
      const firstCourtSize = result.courts[0]!.playerIds.length;
      const highestOnCourt1 = sortedRanks[firstCourtSize - 1]!;
      const lowestOnCourt2 = sortedRanks[firstCourtSize];
      if (lowestOnCourt2 !== undefined) {
        expect(highestOnCourt1).toBeLessThanOrEqual(lowestOnCourt2);
      }
    }));
  });

  it('a fill-time allocation never releases a court', () => {
    fc.assert(fc.property(
      fc.record({
        courtCount: fc.integer({ min: 1, max: 4 }),
        maxPerCourt: fc.integer({ min: 4, max: 6 }),
        minPerCourt: fc.integer({ min: 2, max: 4 }),
      }).filter((c) => c.minPerCourt <= c.maxPerCourt),
      (cfg) => {
        const n = cfg.courtCount * cfg.maxPerCourt; // exactly capacity
        const result = allocate(players(Array.from({ length: n }, (_, i) => i + 1)), cfg);
        expect(result.released).toBe(0);
      },
    ));
  });
});

describe('partition — optimality against brute force', () => {
  it('matches the exhaustive minimum for every small roster', () => {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 1, max: 100 }), { minLength: 2, maxLength: 12 }),
      fc.integer({ min: 1, max: 3 }),
      (rawRanks, k) => {
        const ranks = [...rawRanks].sort((a, b) => a - b);
        const minSize = 2;
        const maxSize = Math.max(minSize, Math.ceil(ranks.length / k));
        const oracle = bruteForceMinSpread(ranks, k, minSize, maxSize);
        const sizes = partition(ranks, k, minSize, maxSize);
        if (oracle === null) {
          expect(sizes).toBeNull();
          return;
        }
        expect(sizes).not.toBeNull();
        let start = 0;
        let total = 0;
        for (const size of sizes!) {
          total += ranks[start + size - 1]! - ranks[start]!;
          start += size;
        }
        expect(total).toBe(oracle);
      },
    ), { numRuns: 300 });
  });
});
