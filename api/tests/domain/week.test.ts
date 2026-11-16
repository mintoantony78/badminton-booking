import { describe, it, expect } from 'vitest';
import {
  addDays, londonDay, londonMidnight, weekOf, weekOpensAt, weekStartDay,
} from '../../src/domain/week.js';

describe('londonDay', () => {
  it('reads an instant on the London calendar, not the UTC one', () => {
    // 23:30 UTC in July is 00:30 the next morning in London.
    expect(londonDay(new Date('2026-07-14T23:30:00.000Z'))).toBe('2026-07-15');
    // The same clock time in January is still the 14th.
    expect(londonDay(new Date('2026-01-14T23:30:00.000Z'))).toBe('2026-01-14');
  });
});

describe('londonMidnight', () => {
  it('is midnight UTC in winter', () => {
    expect(londonMidnight('2026-01-10').toISOString()).toBe('2026-01-10T00:00:00.000Z');
  });

  it('is 23:00 the previous day during BST', () => {
    expect(londonMidnight('2026-07-10').toISOString()).toBe('2026-07-09T23:00:00.000Z');
  });

  // The two days a year the naive guess lands on the wrong side of the change.
  it('holds on the morning the clocks go forward', () => {
    expect(londonMidnight('2026-03-29').toISOString()).toBe('2026-03-29T00:00:00.000Z');
  });

  it('holds on the morning the clocks go back', () => {
    expect(londonMidnight('2026-10-25').toISOString()).toBe('2026-10-24T23:00:00.000Z');
  });
});

describe('weekStartDay', () => {
  // 2026-09-05 is a Saturday.
  it('is the day itself on a Saturday', () => {
    expect(weekStartDay('2026-09-05')).toBe('2026-09-05');
  });

  it('looks back six days on a Friday, not forward one', () => {
    expect(weekStartDay('2026-09-11')).toBe('2026-09-05');
  });

  it('crosses a month boundary', () => {
    // Tuesday 1 September 2026 belongs to the week that began Saturday 29 August.
    expect(weekStartDay('2026-09-01')).toBe('2026-08-29');
  });

  it('agrees for every day of one week', () => {
    const days = Array.from({ length: 7 }, (_, i) => addDays('2026-09-05', i));
    expect(days.map(weekStartDay)).toEqual(days.map(() => '2026-09-05'));
    // And the next day starts a new one.
    expect(weekStartDay(addDays('2026-09-05', 7))).toBe('2026-09-12');
  });
});

describe('weekOf', () => {
  it('runs Saturday to Friday', () => {
    expect(weekOf(new Date('2026-09-09T18:00:00.000Z')))
      .toEqual({ start: '2026-09-05', end: '2026-09-11' });
  });

  it('places a late-evening BST instant in the week its London date belongs to', () => {
    // 23:30 UTC on Friday 11 September is already Saturday the 12th in London,
    // which is the *next* week — the case UTC arithmetic gets wrong.
    expect(weekOf(new Date('2026-09-11T23:30:00.000Z')).start).toBe('2026-09-12');
  });
});

describe('weekOpensAt', () => {
  it('is midnight London on the Friday the week before ends', () => {
    // A Tuesday in the week of Sat 12 September. That week opens a day before
    // it starts: 00:00 on Friday the 11th, which in BST is 23:00 UTC on the
    // 10th. The Friday is the last day of the outgoing week, not a whole week
    // back — "24 hours before the week starts" is one day, and one only.
    expect(weekOpensAt(new Date('2026-09-15T18:00:00.000Z')).toISOString())
      .toBe('2026-09-10T23:00:00.000Z');
  });

  it('opens a winter week at midnight UTC', () => {
    // Tuesday 13 January 2026 is in the week of Sat 10 January, which opens at
    // 00:00 on Friday the 9th — no BST, so midnight UTC exactly.
    expect(weekOpensAt(new Date('2026-01-13T19:00:00.000Z')).toISOString())
      .toBe('2026-01-09T00:00:00.000Z');
  });

  it('gives every slot in a week the same opening instant', () => {
    const saturday = weekOpensAt(new Date('2026-09-12T10:00:00.000Z')).toISOString();
    const friday = weekOpensAt(new Date('2026-09-18T21:00:00.000Z')).toISOString();
    expect(friday).toBe(saturday);
  });
});
