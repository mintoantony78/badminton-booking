import { describe, it, expect } from 'vitest';
import { capacityOf, cutoffAt, isAfterCutoff, validateSlotConfig } from '../../src/domain/rules.js';

describe('capacityOf', () => {
  it('is courtCount times maxPerCourt', () => {
    expect(capacityOf({ courtCount: 3, maxPerCourt: 5 })).toBe(15);
    expect(capacityOf({ courtCount: 1, maxPerCourt: 5 })).toBe(5);
    expect(capacityOf({ courtCount: 4, maxPerCourt: 6 })).toBe(24);
  });
});

describe('cutoffAt', () => {
  it('is exactly 24 hours before the start', () => {
    expect(cutoffAt({ startsAt: '2026-09-08T18:00:00.000Z' }))
      .toBe('2026-09-07T18:00:00.000Z');
  });

  it('handles a start that crosses a month boundary', () => {
    expect(cutoffAt({ startsAt: '2026-10-01T09:30:00.000Z' }))
      .toBe('2026-09-30T09:30:00.000Z');
  });
});

describe('isAfterCutoff', () => {
  const slot = { startsAt: '2026-09-08T18:00:00.000Z' };

  it('is false a minute before the cutoff', () => {
    expect(isAfterCutoff(slot, new Date('2026-09-07T17:59:00.000Z'))).toBe(false);
  });

  it('is true exactly at the cutoff', () => {
    expect(isAfterCutoff(slot, new Date('2026-09-07T18:00:00.000Z'))).toBe(true);
  });

  it('is true after the cutoff', () => {
    expect(isAfterCutoff(slot, new Date('2026-09-08T12:00:00.000Z'))).toBe(true);
  });
});

describe('validateSlotConfig', () => {
  it('accepts the documented defaults', () => {
    expect(validateSlotConfig({ courtCount: 3, maxPerCourt: 5, minPerCourt: 4 })).toEqual([]);
  });

  it('rejects minPerCourt above maxPerCourt', () => {
    expect(validateSlotConfig({ courtCount: 3, maxPerCourt: 4, minPerCourt: 5 }))
      .toContain('minPerCourt must not exceed maxPerCourt');
  });

  it('rejects a slot with no courts', () => {
    expect(validateSlotConfig({ courtCount: 0, maxPerCourt: 5, minPerCourt: 4 }))
      .toContain('courtCount must be at least 1');
  });

  it('rejects a minPerCourt below 1', () => {
    expect(validateSlotConfig({ courtCount: 3, maxPerCourt: 5, minPerCourt: 0 }))
      .toContain('minPerCourt must be at least 1');
  });

  it('reports every problem at once rather than only the first', () => {
    expect(validateSlotConfig({ courtCount: 0, maxPerCourt: 2, minPerCourt: 3 })).toHaveLength(2);
  });

  it('rejects a maxPerCourt below 1', () => {
    expect(validateSlotConfig({ courtCount: 3, maxPerCourt: 0, minPerCourt: 1 }))
      .toContain('maxPerCourt must be at least 1');
  });

  it('rejects a fractional maxPerCourt', () => {
    expect(validateSlotConfig({ courtCount: 3, maxPerCourt: 4.5, minPerCourt: 4 }))
      .toContain('maxPerCourt must be at least 1');
  });

  it('rejects a maxPerCourt that is not actually a number (e.g. a JSON string from a malformed request)', () => {
    const cfg = { courtCount: 3, maxPerCourt: '5' as unknown as number, minPerCourt: 4 };
    expect(validateSlotConfig(cfg)).toContain('maxPerCourt must be at least 1');
  });
});
