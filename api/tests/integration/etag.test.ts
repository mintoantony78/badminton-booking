import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { containers, readSlot, writeSlot, withEtagRetry } from '../../src/infra/cosmos.js';
import { applyBooking } from '../../src/domain/booking.js';
import type { SlotDoc } from '../../src/domain/types.js';

// Emulator-only. Run with: COSMOS_EMULATOR=1 npx vitest run tests/integration
const enabled = process.env.COSMOS_EMULATOR === '1';
const maybe = enabled ? describe : describe.skip;

const NOW = new Date('2026-09-07T10:00:00.000Z');

function baseSlot(id: string): SlotDoc {
  return {
    id, venueId: 'venue-a', venueName: 'Venue A',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 1, maxPerCourt: 5, minPerCourt: 4,
    status: 'OPEN', allocatedAt: null, courtsReleased: 0,
    bookings: Array.from({ length: 4 }, (_, i) => ({
      playerId: `seat${i}`, bookedAt: NOW.toISOString(), status: 'CONFIRMED' as const,
      court: null, pinned: false, withdrawnAt: null, removedBy: null,
    })),
  };
}

maybe('last-seat race against Cosmos', () => {
  const slotId = `slot_race_${Date.now()}`;
  const createdIds: string[] = [slotId];

  beforeAll(async () => {
    await containers.slots.items.upsert(baseSlot(slotId));
  });

  afterAll(async () => {
    await Promise.all(
      createdIds.map((id) => containers.slots.item(id, id).delete().catch(() => undefined)),
    );
  });

  it('gives the last seat to exactly one of two simultaneous bookers', async () => {
    let reads = 0;

    const book = (playerId: string) =>
      withEtagRetry<SlotDoc>(
        async () => {
          reads++;
          const doc = await readSlot(slotId);
          return doc ? { doc } : null;
        },
        (doc) => {
          const result = applyBooking(doc, playerId, NOW);
          return 'error' in result ? result : result.slot;
        },
        (doc, etag) => writeSlot(doc, etag),
      );

    await Promise.all([book('racer-a'), book('racer-b')]);

    const final = await readSlot(slotId);
    const confirmed = final!.bookings.filter((b) => b.status === 'CONFIRMED');
    const waitlisted = final!.bookings.filter((b) => b.status === 'WAITLISTED');

    expect(confirmed).toHaveLength(5);
    expect(waitlisted).toHaveLength(1);
    expect(['racer-a', 'racer-b']).toContain(waitlisted[0]!.playerId);
    // Three reads means one booker's write lost the etag race and retried
    // against fresh state. Two means they serialised and this run proved
    // nothing about concurrency — see the 412 test above for the mechanism.
    console.log(`race reads: ${reads}${reads > 2 ? ' (conflict observed)' : ' (serialised this run)'}`);
  });

  it('rejects a stale write with 412, which is what makes the retry meaningful', async () => {
    const probeId = `slot_probe_${Date.now()}`;
    createdIds.push(probeId);
    await containers.slots.items.upsert({ ...baseSlot(probeId), bookings: [] });

    const first = await readSlot(probeId);
    const staleEtag = first!._etag!;

    await writeSlot({ ...first!, courtsReleased: 1 }, staleEtag);

    await expect(writeSlot({ ...first!, courtsReleased: 2 }, staleEtag)).rejects.toMatchObject({ code: 412 });
  });
});
