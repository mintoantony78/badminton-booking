import { describe, it, expect } from 'vitest';
import { choosePromotions } from '../../src/domain/promotion.js';
import type { AllocPlayer } from '../../src/domain/types.js';

function p(id: string, rank: number, minute: number): AllocPlayer {
  return { playerId: id, rank, bookedAt: `2026-09-01T10:${String(minute).padStart(2, '0')}:00.000Z` };
}

const CONFIG = { courtCount: 2, maxPerCourt: 5, minPerCourt: 4 };

describe('choosePromotions', () => {
  it('promotes the best rank fit over the person who has waited longest', () => {
    // Spec section 12 scenario: Ivy(15) has withdrawn from court 1 (2/3/10/12).
    const confirmed = [
      p('asha', 2, 1), p('cy', 3, 2), p('eve', 10, 3), p('gus', 12, 4),
      p('jo', 60, 5), p('hal', 65, 6), p('fay', 70, 7), p('di', 75, 8), p('ben', 80, 9),
    ];
    const waitlist = [p('lu', 72, 10), p('kip', 5, 11), p('mo', 9, 12)];

    expect(choosePromotions(confirmed, waitlist, 10, CONFIG)).toEqual(['kip']);
  });

  it('promotes nobody when the slot is already at capacity', () => {
    const confirmed = Array.from({ length: 10 }, (_, i) => p(`c${i}`, i + 1, i));
    expect(choosePromotions(confirmed, [p('w', 5, 30)], 10, CONFIG)).toEqual([]);
  });

  it('promotes nobody when the waiting list is empty', () => {
    const confirmed = Array.from({ length: 8 }, (_, i) => p(`c${i}`, i + 1, i));
    expect(choosePromotions(confirmed, [], 10, CONFIG)).toEqual([]);
  });

  it('fills every free seat when several open at once', () => {
    // Three seats free; three on the waiting list, so all three go up.
    const confirmed = Array.from({ length: 7 }, (_, i) => p(`c${i}`, i + 1, i));
    const waitlist = [p('x', 50, 20), p('y', 8, 21), p('z', 9, 22)];
    const promoted = choosePromotions(confirmed, waitlist, 10, CONFIG);
    expect(promoted.sort()).toEqual(['x', 'y', 'z']);
  });

  it('re-scores between promotions rather than picking the top three at once', () => {
    // Two seats. Ranks 8 and 9 both sit near the confirmed cluster of 1..7;
    // 50 is far away. The two near ranks must win both seats.
    const confirmed = Array.from({ length: 8 }, (_, i) => p(`c${i}`, i + 1, i));
    const waitlist = [p('far', 90, 20), p('near1', 8, 21), p('near2', 9, 22)];
    const promoted = choosePromotions(confirmed, waitlist, 10, CONFIG);
    expect(promoted).toHaveLength(2);
    expect(promoted).not.toContain('far');
  });

  it('breaks a scoring tie by earliest booking', () => {
    // Two identical ranks: the earlier booking wins.
    const confirmed = Array.from({ length: 8 }, (_, i) => p(`c${i}`, i + 1, i));
    const waitlist = [p('later', 20, 40), p('earlier', 20, 30)];
    expect(choosePromotions(confirmed, waitlist, 9, CONFIG)).toEqual(['earlier']);
  });

  it('does not mutate the arrays it is given', () => {
    const confirmed = [p('a', 1, 1), p('b', 2, 2), p('c', 3, 3), p('d', 4, 4)];
    const waitlist = [p('e', 5, 5)];
    const confirmedCopy = [...confirmed];
    const waitlistCopy = [...waitlist];
    choosePromotions(confirmed, waitlist, 10, CONFIG);
    expect(confirmed).toEqual(confirmedCopy);
    expect(waitlist).toEqual(waitlistCopy);
  });
});
