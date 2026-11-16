import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { allocate } from '../../src/domain/allocation.js';
import type { AllocPlayer } from '../../src/domain/types.js';

function player(id: string, rank: number, pinnedCourt?: number): AllocPlayer {
  return { playerId: id, rank, bookedAt: `2026-09-01T10:${String(rank % 60).padStart(2, '0')}:00.000Z`, pinnedCourt };
}

const DEFAULTS = { courtCount: 3, maxPerCourt: 5, minPerCourt: 4 };

describe('allocate with pins', () => {
  it('keeps a pinned player on their court while others re-optimise around them', () => {
    // 12 players; without pins they would be 4/4/4 in rank order.
    const roster = [
      player('a', 1), player('b', 2), player('c', 3), player('d', 4),
      player('e', 20), player('f', 21), player('g', 22), player('h', 23),
      player('i', 40), player('j', 41), player('k', 42), player('l', 43),
    ];
    // Pin the strongest player to court 3 against the allocator's wishes.
    roster[0] = player('a', 1, 3);

    const result = allocate(roster, DEFAULTS);
    expect(result.courts).toHaveLength(3);
    expect(result.courts[2]!.playerIds).toContain('a');
    // Every player still seated exactly once.
    expect(result.courts.flatMap((c) => c.playerIds).sort()).toEqual(
      ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'],
    );
  });

  it('honours two pins on different courts', () => {
    const roster = [
      player('a', 1, 2), player('b', 2), player('c', 3), player('d', 4),
      player('e', 20), player('f', 21), player('g', 22), player('h', 23, 1),
      player('i', 40), player('j', 41), player('k', 42), player('l', 43),
    ];
    const result = allocate(roster, DEFAULTS);
    expect(result.courts[1]!.playerIds).toContain('a');
    expect(result.courts[0]!.playerIds).toContain('h');
  });

  it('drops a court when pins make the target sizes infeasible', () => {
    // 12 players want 4/4/4, but six are pinned to court 1. No court can shrink
    // below the minimum of 4, so the only answer is two courts of six.
    const roster = [
      player('a', 1, 1), player('b', 2, 1), player('c', 3, 1),
      player('d', 4, 1), player('e', 5, 1), player('f', 6, 1),
      player('g', 20), player('h', 21), player('i', 22),
      player('j', 40), player('k', 41), player('l', 42),
    ];
    const result = allocate(roster, DEFAULTS);
    expect(result.courts).toHaveLength(2);
    expect(result.released).toBe(1);
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
      expect(result.courts[0]!.playerIds).toContain(id);
    }
    expect(result.courts.flatMap((c) => c.playerIds)).toHaveLength(12);
  });

  it('ignores a pin that names a court which no longer exists', () => {
    // Only 8 confirmed on a 3-court slot: two courts open, so a pin to court 3
    // cannot be honoured and is treated as unpinned rather than crashing.
    const roster = [
      player('a', 1), player('b', 2), player('c', 3), player('d', 4),
      player('e', 40), player('f', 41), player('g', 42), player('h', 43, 3),
    ];
    const result = allocate(roster, DEFAULTS);
    expect(result.courts).toHaveLength(2);
    expect(result.courts.flatMap((c) => c.playerIds)).toHaveLength(8);
  });

  it('always produces a feasible arrangement for arbitrary pins', () => {
    fc.assert(fc.property(
      fc.record({
        ranks: fc.array(fc.integer({ min: 1, max: 100 }), { minLength: 4, maxLength: 18 }),
        courtCount: fc.integer({ min: 1, max: 4 }),
        maxPerCourt: fc.integer({ min: 4, max: 6 }),
        minPerCourt: fc.integer({ min: 2, max: 4 }),
        pinSeed: fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 4, maxLength: 18 }),
      }).filter((r) => r.minPerCourt <= r.maxPerCourt),
      (r) => {
        const roster = r.ranks.map((rank, i) => {
          const pin = r.pinSeed[i] ?? 0;
          return player(`p${i}`, rank, pin === 0 ? undefined : pin);
        });
        const result = allocate(roster, r);
        if (result.underStrength) {
          expect(result.courts).toEqual([]);
          return;
        }
        // Feasible: everyone seated once, no court empty.
        const seated = result.courts.flatMap((c) => c.playerIds);
        expect(new Set(seated).size).toBe(roster.length);
        for (const court of result.courts) {
          expect(court.playerIds.length).toBeGreaterThan(0);
        }
        // Honoured pins land on the court they asked for, when it exists.
        for (const p of roster) {
          if (p.pinnedCourt !== undefined && p.pinnedCourt <= result.courts.length) {
            const seatedOn = result.courts.find((c) => c.playerIds.includes(p.playerId))!.court;
            expect(seatedOn).toBe(p.pinnedCourt);
          }
        }
      },
    ), { numRuns: 300 });
  });
});
