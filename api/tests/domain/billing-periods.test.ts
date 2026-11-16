import { describe, it, expect } from 'vitest';
import {
  billingStart, dayLabel, isCalendarDate, periodFor, removePeriod, upsertPeriod,
} from '../../src/domain/billing.js';
import type { RatePeriod } from '../../src/domain/types.js';

const autumn: RatePeriod = { id: 'rate_a', from: '2026-09-01', to: '2026-12-31', pencePerHour: 500, note: '' };
const spring: RatePeriod = { id: 'rate_b', from: '2027-01-01', to: null, pencePerHour: 600, note: '' };

describe('isCalendarDate', () => {
  it('accepts a real date and refuses a well-shaped impossible one', () => {
    expect(isCalendarDate('2026-02-28')).toBe(true);
    expect(isCalendarDate('2026-02-30')).toBe(false);
    expect(isCalendarDate('01/02/2026')).toBe(false);
    expect(isCalendarDate(20260228)).toBe(false);
  });
});

describe('dayLabel', () => {
  it('names a calendar date the way the refusals read', () => {
    expect(dayLabel('2026-09-01')).toBe('1 Sept 2026');
  });
});

describe('billingStart and periodFor', () => {
  it('starts billing at the earliest from, whatever the stored order', () => {
    expect(billingStart([spring, autumn])).toBe('2026-09-01');
    expect(billingStart([])).toBeNull();
  });

  it('finds the period containing a date, both ends inclusive, open-ended to the future', () => {
    expect(periodFor([autumn, spring], '2026-09-01')).toBe(autumn);
    expect(periodFor([autumn, spring], '2026-12-31')).toBe(autumn);
    expect(periodFor([autumn, spring], '2031-06-01')).toBe(spring);
    expect(periodFor([autumn], '2026-08-31')).toBeNull();
  });
});

describe('upsertPeriod', () => {
  const input = { from: '2027-01-01', to: null, pencePerHour: 600, note: 'Spring' };

  it('adds a period with the id it is given, keeping the list oldest first', () => {
    const result = upsertPeriod([autumn], input, 'rate_new');
    expect(result).toEqual({ periods: [autumn, { id: 'rate_new', ...input }] });
  });

  it('accepts a period that starts the day after another ends', () => {
    expect(upsertPeriod([autumn], input, 'rate_new')).toHaveProperty('periods');
  });

  it('refuses an overlap and names the period it clashes with', () => {
    expect(upsertPeriod([autumn], { ...input, from: '2026-12-31' }, 'rate_new'))
      .toEqual({ error: 'that period overlaps 1 Sept 2026 – 31 Dec 2026' });
  });

  it('tells the admin to end an open-ended period before starting a later one', () => {
    expect(upsertPeriod([spring], { from: '2027-06-01', to: null, pencePerHour: 700 }, 'rate_new'))
      .toEqual({ error: 'set an end date on the period from 1 Jan 2027 first' });
  });

  it('checks an edited period against the others, never against its own old dates', () => {
    const result = upsertPeriod([autumn, spring], { id: 'rate_a', from: '2026-10-01', to: '2026-12-31', pencePerHour: 550 }, 'unused');
    expect(result).toEqual({
      periods: [{ id: 'rate_a', from: '2026-10-01', to: '2026-12-31', pencePerHour: 550, note: '' }, spring],
    });
  });

  it('treats an empty to as open-ended', () => {
    expect(upsertPeriod([], { from: '2026-09-01', to: '', pencePerHour: 500 }, 'rate_new'))
      .toEqual({ periods: [{ id: 'rate_new', from: '2026-09-01', to: null, pencePerHour: 500, note: '' }] });
  });

  it.each([
    [{ from: '2026-02-30', to: null, pencePerHour: 500 }, 'from must be a YYYY-MM-DD date'],
    [{ from: '2026-09-01', to: 'soon', pencePerHour: 500 }, 'to must be a YYYY-MM-DD date, or empty for no end'],
    [{ from: '2026-09-01', to: '2026-08-31', pencePerHour: 500 }, 'to must not be before from'],
    [{ from: '2026-09-01', to: null, pencePerHour: -1 }, 'the rate must be a whole number of pence, zero or more'],
    [{ from: '2026-09-01', to: null, pencePerHour: 5.5 }, 'the rate must be a whole number of pence, zero or more'],
    [{ from: '2026-09-01', to: null, pencePerHour: 500, note: 'x'.repeat(501) }, 'a note must be at most 500 characters'],
  ])('refuses %o', (bad, error) => {
    expect(upsertPeriod([], bad, 'rate_new')).toEqual({ error });
  });

  it('reports an unknown id as not found rather than adding it', () => {
    expect(upsertPeriod([autumn], { id: 'rate_gone', ...input }, 'unused'))
      .toEqual({ error: 'rate period not found', notFound: true });
  });
});

describe('removePeriod', () => {
  it('removes the period with that id and nothing else', () => {
    expect(removePeriod([autumn, spring], 'rate_a')).toEqual({ periods: [spring] });
  });

  it('reports an unknown id as not found', () => {
    expect(removePeriod([autumn], 'rate_gone')).toEqual({ error: 'rate period not found', notFound: true });
  });
});
