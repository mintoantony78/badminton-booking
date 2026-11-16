import { describe, it, expect } from 'vitest';
import { applySlotEdit, movedSession } from '../../src/domain/slotEdit.js';
import type { SlotDoc } from '../../src/domain/types.js';

const NOW = new Date('2026-09-01T12:00:00.000Z');

function slot(over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 's1', venueId: 'v1', venueName: 'Hall One',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 2, maxPerCourt: 5, minPerCourt: 4, status: 'OPEN',
    allocatedAt: null, courtsReleased: 0, bookings: [], free: false, ...over,
  };
}

const edited = (s: SlotDoc, changes: Parameters<typeof applySlotEdit>[1], now = NOW): SlotDoc => {
  const result = applySlotEdit(s, changes, now);
  if ('error' in result) throw new Error(result.error);
  return result.slot;
};

describe('applySlotEdit', () => {
  it('changes every field an admin can set', () => {
    const next = edited(slot(), {
      venueId: 'v2', venueName: 'Hall Two',
      startsAt: '2026-09-09T19:00:00.000Z', endsAt: '2026-09-09T21:30:00.000Z',
      courtCount: 4, maxPerCourt: 6, minPerCourt: 3, free: true,
    });
    expect(next).toMatchObject({
      venueId: 'v2', venueName: 'Hall Two',
      startsAt: '2026-09-09T19:00:00.000Z', endsAt: '2026-09-09T21:30:00.000Z',
      courtCount: 4, maxPerCourt: 6, minPerCourt: 3, free: true,
    });
  });

  it('leaves what it is not given alone', () => {
    expect(edited(slot(), { courtCount: 3 })).toEqual({ ...slot(), courtCount: 3 });
  });

  it('refuses a session that ends before it starts, or at the same moment', () => {
    expect(applySlotEdit(slot(), { endsAt: '2026-09-08T17:00:00.000Z' }, NOW)).toEqual({ error: 'the session must end after it starts' });
    expect(applySlotEdit(slot(), { startsAt: '2026-09-08T20:00:00.000Z' }, NOW)).toEqual({ error: 'the session must end after it starts' });
  });

  it('refuses an impossible court set-up, with the same rules as creating a slot', () => {
    expect(applySlotEdit(slot(), { courtCount: 0 }, NOW)).toMatchObject({ error: expect.stringContaining('courtCount') });
    expect(applySlotEdit(slot(), { minPerCourt: 6 }, NOW)).toMatchObject({ error: expect.stringContaining('minPerCourt must not exceed') });
  });

  it('lets a finished or cancelled session change only whether it was free', () => {
    for (const status of ['COMPLETED', 'CANCELLED'] as const) {
      expect(edited(slot({ status }), { free: true }).free).toBe(true);
      expect(applySlotEdit(slot({ status }), { courtCount: 3 }, NOW)).toMatchObject({ error: expect.stringContaining('only whether it was a free session') });
    }
  });

  it('reopens a settled slot moved back out of its last 24 hours, so it is settled again at the new time', () => {
    const settled = slot({ status: 'ALLOCATED', allocatedAt: '2026-09-07T18:00:00.000Z' });
    const pastCutoff = new Date('2026-09-07T19:00:00.000Z');
    const moved = edited(settled, { startsAt: '2026-09-15T18:00:00.000Z', endsAt: '2026-09-15T20:00:00.000Z' }, pastCutoff);
    expect(moved).toMatchObject({ status: 'OPEN', allocatedAt: null });
  });

  it('keeps a settled slot settled when its new start is still inside the last 24 hours', () => {
    const settled = slot({ status: 'ALLOCATED', allocatedAt: '2026-09-07T18:00:00.000Z' });
    const pastCutoff = new Date('2026-09-07T19:00:00.000Z');
    expect(edited(settled, { startsAt: '2026-09-08T18:30:00.000Z' }, pastCutoff).status).toBe('ALLOCATED');
    expect(edited(settled, { courtCount: 3 }, pastCutoff).status).toBe('ALLOCATED');
  });
});

describe('movedSession', () => {
  it('is true for a new time or venue, and false for anything else', () => {
    expect(movedSession(slot(), slot({ startsAt: '2026-09-08T18:30:00.000Z' }))).toBe(true);
    expect(movedSession(slot(), slot({ endsAt: '2026-09-08T21:00:00.000Z' }))).toBe(true);
    expect(movedSession(slot(), slot({ venueId: 'v2' }))).toBe(true);
    expect(movedSession(slot(), slot({ courtCount: 4, free: true }))).toBe(false);
  });
});
