import { describe, it, expect } from 'vitest';
import { terminalStatusFor } from '../../src/services/tickService.js';
import type { SlotDoc } from '../../src/domain/types.js';

function slot(status: SlotDoc['status']): SlotDoc {
  return {
    id: 's1', venueId: 'v', venueName: 'V',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
    status, allocatedAt: null, courtsReleased: 0, bookings: [],
  };
}

describe('terminalStatusFor', () => {
  it('completes a slot that was allocated and has now finished', () => {
    expect(terminalStatusFor(slot('ALLOCATED'))).toBe('COMPLETED');
  });

  it('cancels an UNDER_STRENGTH slot the admin never decided on', () => {
    // Spec section 6.2: no slot may sit non-terminal forever.
    expect(terminalStatusFor(slot('UNDER_STRENGTH'))).toBe('CANCELLED');
  });

  it('completes an OPEN slot that somehow reached its end time', () => {
    expect(terminalStatusFor(slot('OPEN'))).toBe('COMPLETED');
  });
});
