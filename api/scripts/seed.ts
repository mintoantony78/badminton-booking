import { containers } from '../src/infra/cosmos.js';
import { reconcile } from '../src/domain/booking.js';
import type { BookingEntry, CategoryDoc, EmailIndexDoc, PlayerDoc, RatesDoc, SlotDoc, VenueDoc } from '../src/domain/types.js';

const PLAYERS: Array<{ name: string; email: string; rank: number; isAdmin: boolean }> = [
  { name: 'Ada (admin)', email: 'admin@example.com', rank: 6, isAdmin: true },
  { name: 'Bo',    email: 'bo@example.com',    rank: 2,  isAdmin: false },
  { name: 'Cleo',  email: 'cleo@example.com',  rank: 3,  isAdmin: false },
  { name: 'Dev',   email: 'dev@example.com',   rank: 10, isAdmin: false },
  { name: 'Eze',   email: 'eze@example.com',   rank: 14, isAdmin: false },
  { name: 'Fay',   email: 'fay@example.com',   rank: 50, isAdmin: false },
  { name: 'Gus',   email: 'gus@example.com',   rank: 51, isAdmin: false },
  { name: 'Hana',  email: 'hana@example.com',  rank: 55, isAdmin: false },
  { name: 'Ivo',   email: 'ivo@example.com',   rank: 60, isAdmin: false },
];

/** A seeded player's id: stable, derived from the address, used by the slot
 *  fixtures below to book people onto slots. */
function idFor(email: string): string {
  return `p_${email.split('@')[0]}`;
}

function daysFromNow(days: number, hour: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString();
}

/**
 * Days from today to the Friday that ends the current club week; 0 on a Friday.
 *
 * The card view opens on the current week, so a slot seeded a *fixed* number of
 * days ahead lands in next week whenever the seed runs late in the week — and
 * the demo then opens on "No slots this week", which is the one thing this slot
 * exists to prevent. Anchoring to the end of the current week is correct on
 * every weekday.
 *
 * It also keeps something bookable every day of the week: on a Friday this
 * slot is inside its own 24-hour cutoff, but that is precisely the day next
 * week's slots open, so the seven-days-out slot takes over.
 *
 * Weekday is derived from the London calendar date, not UTC, to avoid BST edge
 * cases where UTC and London date boundaries differ. During the last hour of a
 * UTC day in BST, London has already rolled over to the next calendar day, and
 * calculating weekday from UTC would land the slot in the previous week.
 */
function daysToEndOfWeek(): number {
  const london = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const parts = london.split('-');
  const y = parts[0] ?? '2000';
  const m = parts[1] ?? '01';
  const d = parts[2] ?? '01';
  const dow = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d))).getUTCDay(); // Sunday = 0
  // Position within a Saturday-to-Friday week: Saturday 0 … Friday 6.
  return 6 - ((dow + 1) % 7);
}

function entry(
  playerId: string,
  status: BookingEntry['status'],
  over: Partial<BookingEntry> = {},
): BookingEntry {
  return {
    playerId, bookedAt: daysFromNow(-30, 9), status,
    court: null, pinned: false, withdrawnAt: null, removedBy: null, ...over,
  };
}

async function seed(): Promise<void> {
  // CategoryDoc requires sortOrder and VenueDoc requires defaultCourtCount —
  // both are non-optional in types.ts, and createSlot falls back to the venue's
  // defaultCourtCount when a request omits courtCount.
  // Three, so the admin players list has a category filter worth using: the
  // ranks below put four players in Advanced and five in Intermediate, and
  // Beginner starts empty for a new member to be added into.
  const categories: CategoryDoc[] = [
    { id: 'cat-advanced', name: 'Advanced', sortOrder: 1 },
    { id: 'cat-intermediate', name: 'Intermediate', sortOrder: 2 },
    { id: 'cat-beginner', name: 'Beginner', sortOrder: 3 },
  ];
  for (const c of categories) await containers.categories.items.upsert(c);

  const venue: VenueDoc = { id: 'venue-a', name: 'Riverside Sports Hall', defaultCourtCount: 2 };
  await containers.venues.items.upsert(venue);

  // One open-ended rate from a fixed date, so the demo shows real dues from the
  // first sign-in and the billing start stays put when the seed is re-run on a
  // later day. It upserts the whole document, so a re-seed also resets any rate
  // changed on the Rates & fees screen — the same as it does for members.
  const rates: RatesDoc = {
    id: 'rates',
    periods: [{ id: 'rate_demo', from: '2026-01-01', to: null, pencePerHour: 500, note: 'Demo rate' }],
    updatedBy: 'p_admin',
    updatedAt: new Date().toISOString(),
  };
  await containers.settings.items.upsert(rates);
  console.log('rates ready: £5.00 an hour from 2026-01-01');

  for (const p of PLAYERS) {
    const id = idFor(p.email);
    const player: PlayerDoc = {
      id,
      name: p.name,
      email: p.email.toLowerCase(),
      status: 'APPROVED',
      rank: p.rank,
      categoryId: p.rank <= 15 ? 'cat-advanced' : 'cat-intermediate',
      isAdmin: p.isAdmin,
      createdAt: new Date().toISOString(),
    };
    await containers.players.items.upsert(player);

    // Both documents, always. Sign-in resolves an address through emailIndex,
    // never by scanning players — a seeded player with no index row can never
    // receive a magic link, and the failure looks like "the link was never sent"
    // rather than anything pointing at the seed.
    const index: EmailIndexDoc = {
      id: p.email.toLowerCase(),
      email: p.email.toLowerCase(),
      playerId: id,
      claimedAt: new Date().toISOString(),
    };
    await containers.emailIndex.items.upsert(index);
    console.log(`player ready: ${p.email} (rank ${p.rank}${p.isAdmin ? ', admin' : ''})`);
  }

  // Both capacities are load-bearing for the README walkthrough, and neither is
  // reachable through the admin create-slot form (it has no minPerCourt field,
  // so maxPerCourt cannot go below 4 there, and courtCount * maxPerCourt is the
  // only lever). Changing either number without rewriting the walkthrough breaks
  // the demonstration silently — the slot simply never fills and nothing says so.
  const slots: SlotDoc[] = [
    {
      // Tomorrow, because a week opens for booking only on the Friday before it
      // starts: the days left in the current week are the only ones a member can
      // book on every weekday, and tomorrow is the one that always exists — on a
      // Friday it falls into next week, which that Friday has just opened.
      //
      // Capacity 8 = exactly the eight non-admin seeded players. Filling it fires
      // reconcile's `shouldAllocate` and allocate() opens both courts
      // (min(2, floor(8/4)) = 2, maxAllowed = max(4, ceil(8/2)) = 4), splitting the
      // roster at the rank gap: {2,3,10,14} on one court, {50,51,55,60} on the other.
      // At maxPerCourt 5 (capacity 10) nine accounts can never fill it and the whole
      // rank-allocation demonstration never runs.
      id: `slot_${daysFromNow(1, 18).replace(/[:.]/g, '')}_venue-a`,
      venueId: 'venue-a', venueName: 'Riverside Sports Hall',
      startsAt: daysFromNow(1, 18), endsAt: daysFromNow(1, 20),
      courtCount: 2, maxPerCourt: 4, minPerCourt: 4,
      status: 'OPEN', allocatedAt: null, courtsReleased: 0, bookings: [],
    },
    {
      // Tomorrow as well, two hours later, for the same reason — and two hours
      // apart so the two slots keep distinct ids on a Thursday, when tomorrow and
      // the end of the week are the same day.
      // Capacity 5 on one court, so a sixth booker overflows onto the waiting list.
      id: `slot_${daysFromNow(1, 20).replace(/[:.]/g, '')}_venue-a`,
      venueId: 'venue-a', venueName: 'Riverside Sports Hall',
      startsAt: daysFromNow(1, 20), endsAt: daysFromNow(1, 22),
      courtCount: 1, maxPerCourt: 5, minPerCourt: 4,
      status: 'OPEN', allocatedAt: null, courtsReleased: 0, bookings: [],
    },
    {
      // The last day of the current week, so the card view opens on something
      // rather than on "No slots this week" even on a Friday, when both slots
      // above have moved into next week. Capacity 8, two players already on it.
      // 19:00 keeps it clear of the 18:00 and 20:00 slots on a Thursday.
      id: `slot_${daysFromNow(daysToEndOfWeek(), 19).replace(/[:.]/g, '')}_venue-a`,
      venueId: 'venue-a', venueName: 'Riverside Sports Hall',
      startsAt: daysFromNow(daysToEndOfWeek(), 19), endsAt: daysFromNow(daysToEndOfWeek(), 21),
      courtCount: 2, maxPerCourt: 4, minPerCourt: 4,
      status: 'OPEN', allocatedAt: null, courtsReleased: 0,
      // Five confirmed, which is past minPerCourt: the courts are grouped from
      // the fourth booking, so this slot arrives already showing one court of
      // five. Three players are left free (Eze, Hana, Ivo) — booking all three
      // takes it to eight and splits it across both courts, which is the
      // re-allocation worth watching in the demo.
      bookings: [
        entry('p_bo', 'CONFIRMED'), entry('p_cleo', 'CONFIRMED'), entry('p_dev', 'CONFIRMED'),
        entry('p_fay', 'CONFIRMED'), entry('p_gus', 'CONFIRMED'),
      ],
    },
    {
      // Next week, which does not open for booking until the coming Friday: this
      // is the slot whose pill reads "Opens Fri …" for most of the week.
      id: `slot_${daysFromNow(7, 18).replace(/[:.]/g, '')}_venue-a`,
      venueId: 'venue-a', venueName: 'Riverside Sports Hall',
      startsAt: daysFromNow(7, 18), endsAt: daysFromNow(7, 20),
      courtCount: 2, maxPerCourt: 4, minPerCourt: 4,
      status: 'OPEN', allocatedAt: null, courtsReleased: 0, bookings: [],
    },
    {
      // The week after next — beyond the two weeks a member may see, so this one
      // appears for an admin and for nobody else.
      id: `slot_${daysFromNow(14, 18).replace(/[:.]/g, '')}_venue-a`,
      venueId: 'venue-a', venueName: 'Riverside Sports Hall',
      startsAt: daysFromNow(14, 18), endsAt: daysFromNow(14, 20),
      courtCount: 1, maxPerCourt: 5, minPerCourt: 4,
      status: 'OPEN', allocatedAt: null, courtsReleased: 0, bookings: [],
    },
    {
      // A completed slot carrying four of the five outcomes, including the
      // withdraw-then-rebook pair that must show as two rows for one player.
      id: `slot_${daysFromNow(-6, 18).replace(/[:.]/g, '')}_venue-a`,
      venueId: 'venue-a', venueName: 'Riverside Sports Hall',
      startsAt: daysFromNow(-6, 18), endsAt: daysFromNow(-6, 20),
      courtCount: 2, maxPerCourt: 4, minPerCourt: 4,
      status: 'COMPLETED', allocatedAt: daysFromNow(-8, 9), courtsReleased: 0,
      bookings: [
        entry('p_bo', 'CONFIRMED', { court: 1 }),
        entry('p_cleo', 'CONFIRMED', { court: 1 }),
        entry('p_dev', 'WITHDRAWN', { withdrawnAt: daysFromNow(-9, 12) }),
        entry('p_dev', 'CONFIRMED', { court: 2, bookedAt: daysFromNow(-8, 12) }),
        entry('p_eze', 'WAITLISTED'),
        entry('p_fay', 'REMOVED', { removedBy: 'p_admin' }),
      ],
    },
    {
      // A cancelled slot, which is where the fifth outcome comes from — and
      // where the precedence rule is visible: Dev withdrew before it was
      // cancelled and must still read "Withdrew", not "Slot cancelled".
      id: `slot_${daysFromNow(-13, 18).replace(/[:.]/g, '')}_venue-a`,
      venueId: 'venue-a', venueName: 'Riverside Sports Hall',
      startsAt: daysFromNow(-13, 18), endsAt: daysFromNow(-13, 20),
      courtCount: 1, maxPerCourt: 5, minPerCourt: 4,
      status: 'CANCELLED', allocatedAt: null, courtsReleased: 0,
      bookings: [
        entry('p_bo', 'CONFIRMED'),
        entry('p_dev', 'WITHDRAWN', { withdrawnAt: daysFromNow(-15, 12) }),
      ],
    },
  ];

  // Run the real allocator over the seeded rosters rather than writing court
  // numbers by hand: these documents go straight into Cosmos without passing
  // through a route, so nothing else would ever group them, and a hand-written
  // grouping could disagree with what the allocator actually does.
  const rankOf = (playerId: string): number =>
    PLAYERS.find((p) => idFor(p.email) === playerId)?.rank ?? Number.MAX_SAFE_INTEGER;


  for (const raw of slots) {
    const slot = raw.status === 'OPEN' ? reconcile(raw, rankOf, new Date()).slot : raw;
    await containers.slots.items.upsert(slot);
    console.log(`slot ready: ${slot.startsAt} (${slot.courtCount} courts, capacity ${slot.courtCount * slot.maxPerCourt})`);
  }
}

await seed();
