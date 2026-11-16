import { describe, it, expect } from 'vitest';
import { slotDetailFor } from '../../src/routes/slots.js';
import type { PlayerDoc, SlotDoc } from '../../src/domain/types.js';

const admin: PlayerDoc = {
  id: 'p_admin', email: 'admin@example.com', name: 'Ada', rank: 6, categoryId: 'cat',
  status: 'APPROVED', isAdmin: true, createdAt: '2026-01-01T00:00:00.000Z',
};
const slot: SlotDoc = {
  id: 's1', venueId: 'v', venueName: 'Hall',
  startsAt: '2026-09-05T17:00:00.000Z', endsAt: '2026-09-05T19:00:00.000Z',
  courtCount: 1, maxPerCourt: 5, minPerCourt: 4, status: 'COMPLETED',
  allocatedAt: null, courtsReleased: 0, bookings: [],
};

describe('slotDetailFor — free', () => {
  it('tells the roster whether the session is free, and treats an old slot with no flag as charged', () => {
    expect(slotDetailFor({ ...slot, free: true }, admin, new Map(), true)).toMatchObject({ free: true });
    expect(slotDetailFor(slot, admin, new Map(), true)).toMatchObject({ free: false });
  });
});
