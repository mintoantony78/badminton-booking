import { describe, it, expect, vi, beforeEach } from 'vitest';
import { reconcile, applyWithdrawal } from '../../src/domain/booking.js';
import type { BookingEntry, PlayerDoc, SlotDoc } from '../../src/domain/types.js';

import { effectsFor } from '../../src/services/slotService.js';

const NOW = new Date('2026-09-07T10:00:00.000Z');
const AFTER_CUTOFF = new Date('2026-09-08T10:00:00.000Z');

const NAMES = ['asha', 'cy', 'eve', 'gus', 'ivy', 'jo', 'hal', 'fay', 'di', 'ben', 'kip', 'lu'];
const RANKS: Record<string, number> = {
  asha: 2, cy: 3, eve: 10, gus: 12, ivy: 15,
  jo: 60, hal: 65, fay: 70, di: 75, ben: 80, kip: 5, lu: 72,
};

const players = new Map<string, PlayerDoc>(NAMES.map((id) => [id, {
  id, email: `${id}@example.com`, name: id.toUpperCase(), rank: RANKS[id]!,
  categoryId: 'cat', status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z',
}]));
const rankOf = (id: string): number => RANKS[id] ?? 100;

function booking(playerId: string, minute: number, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId, bookedAt: `2026-09-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
    status: 'CONFIRMED', court: null, pinned: false, withdrawnAt: null, removedBy: null, ...over,
  };
}

function slot(bookings: BookingEntry[], over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 's1', venueId: 'venue-a', venueName: 'Venue A',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
    status: 'OPEN', allocatedAt: null, courtsReleased: 0, bookings, ...over,
  };
}

const TEN = NAMES.slice(0, 10);

describe('effectsFor', () => {
  it('emails every confirmed player their court when a slot is allocated', () => {
    const before = slot(TEN.map((id, i) => booking(id, i)));
    // At the cutoff, which is when courts stop moving and the club is told.
    const result = reconcile(before, rankOf, AFTER_CUTOFF, { finalise: true });
    const { emails } = effectsFor(before, result, players);

    const allocated = emails.filter((e) => e.template === 'SLOT_ALLOCATED');
    expect(allocated).toHaveLength(10);
    const asha = allocated.find((e) => e.to === 'asha@example.com')!;
    expect(asha.payload.court).toBe(1);
    // Court-mates are named, and the player is not listed among them.
    expect(asha.payload.courtMates).toEqual(expect.arrayContaining([expect.stringContaining('CY')]));
    expect(JSON.stringify(asha.payload.courtMates)).not.toContain('ASHA');
  });

  it('says nothing at all about a provisional arrangement', () => {
    // The same ten players, grouped before the cutoff. Every one of them has
    // just been given a court — and none of them hears about it, because the
    // next booking or withdrawal can regroup them all over again.
    const before = slot(TEN.map((id, i) => booking(id, i)));
    const result = reconcile(before, rankOf, NOW);

    expect(result.slot.status).toBe('OPEN');
    expect(result.slot.bookings.filter((b) => b.court !== null)).toHaveLength(10);
    expect(effectsFor(before, result, players, ['admin@club.example']).emails).toEqual([]);
  });

  it('says nothing when an admin rearranges a provisional slot either', () => {
    const before = slot(
      TEN.map((id, i) => booking(id, i, { court: i % 2 === 0 ? 1 : 2 })),
    );
    const result = reconcile(before, rankOf, NOW);

    expect(result.courtChanges.length).toBeGreaterThan(0);
    expect(effectsFor(before, result, players, ['admin@club.example']).emails).toEqual([]);
  });

  it('sends nothing to a player whose court did not change', () => {
    const before = slot(
      TEN.map((id, i) => booking(id, i, { court: i < 5 ? 1 : 2 })),
      { status: 'ALLOCATED', allocatedAt: NOW.toISOString() },
    );
    const result = reconcile(before, rankOf, NOW);
    expect(effectsFor(before, result, players).emails).toEqual([]);
  });

  it('sends COURT_CHANGED only to players who moved', () => {
    // Start from a deliberately wrong arrangement so re-allocation moves people.
    const before = slot(
      TEN.map((id, i) => booking(id, i, { court: i % 2 === 0 ? 1 : 2 })),
      { status: 'ALLOCATED', allocatedAt: NOW.toISOString() },
    );
    const result = reconcile(before, rankOf, NOW);
    const changed = effectsFor(before, result, players).emails
      .filter((e) => e.template === 'COURT_CHANGED');

    expect(changed.length).toBeGreaterThan(0);
    expect(changed.length).toBeLessThan(10);
  });

  it('emails a promoted player WAITLIST_PROMOTED rather than COURT_CHANGED', () => {
    const bookings = [
      ...TEN.filter((id) => id !== 'ivy').map((id, i) => booking(id, i)),
      booking('ivy', 4, { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T10:00:00.000Z' }),
      booking('lu', 20, { status: 'WAITLISTED' }),
      booking('kip', 21, { status: 'WAITLISTED' }),
    ];
    const before = slot(bookings, { status: 'ALLOCATED' });
    const result = reconcile(before, rankOf, NOW);
    const emails = effectsFor(before, result, players).emails;

    expect(result.promoted).toEqual(['kip']);
    expect(emails.find((e) => e.to === 'kip@example.com')!.template).toBe('WAITLIST_PROMOTED');
    expect(emails.some((e) => e.to === 'lu@example.com')).toBe(false);
  });

  it('tells the admins when courts are released', () => {
    const before = slot(TEN.slice(0, 5).map((id, i) => booking(id, i)), { courtCount: 3 });
    const result = reconcile(before, rankOf, AFTER_CUTOFF, { finalise: true });
    const released = effectsFor(before, result, players, ['admin@club.example']).emails
      .filter((e) => e.template === 'COURTS_RELEASED');

    expect(released).toHaveLength(1);
    expect(released[0]!.payload).toMatchObject({ released: 2, remaining: 1 });
  });

  it('tells the admins when a slot is under strength, and tells players nothing yet', () => {
    const before = slot(TEN.slice(0, 3).map((id, i) => booking(id, i)));
    const result = reconcile(before, rankOf, AFTER_CUTOFF, { finalise: true });
    const emails = effectsFor(before, result, players, ['admin@club.example']).emails;

    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({ to: 'admin@club.example', template: 'SLOT_UNDER_STRENGTH' });
  });

  it('tells waitlisted players their position when the slot allocates, alongside confirmed players their court (I3)', () => {
    const bookings = [
      ...TEN.map((id, i) => booking(id, i)),
      booking('lu', 10, { status: 'WAITLISTED' }),
      booking('kip', 11, { status: 'WAITLISTED' }),
    ];
    const before = slot(bookings); // OPEN, capacity 10 (2 courts x 5) — exactly full
    const result = reconcile(before, rankOf, AFTER_CUTOFF, { finalise: true });
    const emails = effectsFor(before, result, players).emails;

    const allocated = emails.filter((e) => e.template === 'SLOT_ALLOCATED');
    expect(allocated).toHaveLength(10);

    const waitlisted = emails.filter((e) => e.template === 'SLOT_ALLOCATED_WAITLISTED');
    expect(waitlisted).toHaveLength(2);
    expect(waitlisted.find((e) => e.to === 'lu@example.com')!.payload).toMatchObject({ position: 1 });
    expect(waitlisted.find((e) => e.to === 'kip@example.com')!.payload).toMatchObject({ position: 2 });
  });

  it('emails a waitlisted player exactly once when they also hold a second entry, dead or live (I3)', () => {
    // Two shapes in one document, because they falsify different halves of the
    // guard `!isLive(booking) || booking.status !== 'WAITLISTED'`:
    //
    //  - lu holds WITHDRAWN + WAITLISTED. This is the ordinary, reachable shape
    //    (spec 6.1: a withdrawn player may re-book) and it falsifies dropping the
    //    isLive half — but NOT the status half, because a WITHDRAWN entry is not
    //    live either, so `isLive` alone still emails lu once.
    //  - kip holds CONFIRMED + WAITLISTED. No API call produces this (applyBooking
    //    refuses a second live entry), but reconcile will read such a document if
    //    one exists in Cosmos, and it is the only shape that separates the two
    //    halves: with `isLive` alone, kip's CONFIRMED entry also passes the filter
    //    AND has a non-null waitlistPosition, so kip gets the waitlist email twice.
    const bookings = [
      ...TEN.map((id, i) => booking(id, i)),
      booking('lu', 5, { status: 'WITHDRAWN', withdrawnAt: '2026-09-01T09:00:00.000Z' }),
      booking('lu', 10, { status: 'WAITLISTED' }),
      booking('kip', 11),
      booking('kip', 12, { status: 'WAITLISTED' }),
    ];
    const before = slot(bookings);
    const result = reconcile(before, rankOf, AFTER_CUTOFF, { finalise: true });
    const emails = effectsFor(before, result, players).emails;

    const luEmails = emails.filter((e) => e.to === 'lu@example.com');
    expect(luEmails).toHaveLength(1);
    expect(luEmails[0]!.template).toBe('SLOT_ALLOCATED_WAITLISTED');
    expect(luEmails[0]!.payload).toMatchObject({ position: 1 });

    const kipWaitlist = emails.filter(
      (e) => e.to === 'kip@example.com' && e.template === 'SLOT_ALLOCATED_WAITLISTED',
    );
    expect(kipWaitlist).toHaveLength(1);
    expect(kipWaitlist[0]!.payload).toMatchObject({ position: 2 });
  });
});
