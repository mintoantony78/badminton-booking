import { capacityOf, closeHoursText, isAfterCutoff, isBeforeOpen, opensOnLabel } from './rules.js';
import { DEFAULT_BOOKING_RULES, type BookingRules } from './bookingRules.js';
import { allocate, MAX_PINS_ERROR } from './allocation.js';
import { choosePromotions } from './promotion.js';
import type { AllocPlayer, BookingEntry, SlotDoc } from './types.js';

export type TransitionResult = { slot: SlotDoc } | { error: string };

/**
 * A booking that still counts. WITHDRAWN and REMOVED entries are retained for the
 * audit trail (spec section 4.5) and a withdrawn player may re-book (section 6.1),
 * so a slot legitimately holds more than one entry per player — at most one of
 * which is live. Every reader and every writer must use this distinction.
 */
export function isLive(b: BookingEntry): boolean {
  return b.status === 'CONFIRMED' || b.status === 'WAITLISTED';
}

export function confirmedOf(slot: SlotDoc): BookingEntry[] {
  return slot.bookings.filter((b) => b.status === 'CONFIRMED');
}

export function waitlistOf(slot: SlotDoc): BookingEntry[] {
  return slot.bookings
    .filter((b) => b.status === 'WAITLISTED')
    .sort((a, b) => (a.bookedAt < b.bookedAt ? -1 : a.bookedAt > b.bookedAt ? 1 : 0));
}

/** 1-based queue position. Informational only — promotion is by rank fit (spec D4/D5). */
export function waitlistPosition(slot: SlotDoc, playerId: string): number | null {
  const index = waitlistOf(slot).findIndex((b) => b.playerId === playerId);
  return index === -1 ? null : index + 1;
}

function replaceBookings(slot: SlotDoc, bookings: BookingEntry[]): SlotDoc {
  return { ...slot, bookings };
}

export interface BookingOptions {
  /**
   * An admin is placing this player (spec section 6.1: "The admin can always
   * act, including after the cutoff"). Lifts the booking window at both ends
   * and nothing else: a cancelled or finished slot, a second live booking and
   * a full slot's waiting list all still apply.
   */
  byAdmin?: boolean;
  /** The club's booking window (Admin → Settings); the long-standing default if absent. */
  rules?: BookingRules;
}

export function applyBooking(
  slot: SlotDoc,
  playerId: string,
  now: Date,
  options: BookingOptions = {},
): { slot: SlotDoc; status: 'CONFIRMED' | 'WAITLISTED' } | { error: string } {
  if (slot.status === 'CANCELLED') return { error: 'this slot has been cancelled' };
  if (slot.status === 'COMPLETED') return { error: 'this slot has already taken place' };
  // Both ends of the window, in the order they arrive: a slot opens in its
  // weekly release and closes a set number of hours before it starts. Neither
  // binds an admin.
  const rules = options.rules ?? DEFAULT_BOOKING_RULES;
  if (!options.byAdmin) {
    if (isBeforeOpen(slot, now, rules)) {
      return { error: `booking for this slot opens on ${opensOnLabel(slot, rules)}` };
    }
    if (isAfterCutoff(slot, now, rules)) {
      return { error: `bookings closed ${closeHoursText(rules)} before the start time` };
    }
  }
  if (slot.bookings.some((b) => b.playerId === playerId && isLive(b))) {
    return { error: 'already booked on this slot' };
  }

  const status = confirmedOf(slot).length < capacityOf(slot) ? 'CONFIRMED' : 'WAITLISTED';
  const entry: BookingEntry = {
    playerId,
    bookedAt: now.toISOString(),
    status,
    court: null,
    pinned: false,
    withdrawnAt: null,
    removedBy: null,
  };
  return { slot: replaceBookings(slot, [...slot.bookings, entry]), status };
}

export function applyWithdrawal(
  slot: SlotDoc, playerId: string, now: Date, rules: BookingRules = DEFAULT_BOOKING_RULES,
): TransitionResult {
  if (slot.status === 'CANCELLED') return { error: 'this slot has been cancelled' };
  if (isAfterCutoff(slot, now, rules)) {
    return { error: `withdrawals close ${closeHoursText(rules)} before the start time` };
  }
  return release(slot, playerId, 'WITHDRAWN', { withdrawnAt: now.toISOString() }, 'no booking to withdraw');
}

export function applyRemoval(
  slot: SlotDoc,
  playerId: string,
  removedBy: string,
  _now: Date,
): TransitionResult {
  // Deliberately no cutoff check: the admin can always act (spec section 6.1).
  return release(slot, playerId, 'REMOVED', { removedBy }, 'no booking to remove');
}

function release(
  slot: SlotDoc,
  playerId: string,
  status: 'WITHDRAWN' | 'REMOVED',
  stamp: Partial<BookingEntry>,
  notFound: string,
): TransitionResult {
  const index = slot.bookings.findIndex((b) => b.playerId === playerId && isLive(b));
  if (index === -1) return { error: notFound };

  const bookings = [...slot.bookings];
  bookings[index] = {
    ...bookings[index]!,
    ...stamp,
    status,
    court: null,
    pinned: false,
  };
  return { slot: replaceBookings(slot, bookings) };
}

export type RankOf = (playerId: string) => number;

export interface ReconcileOptions {
  /** Allocate even if the slot is neither full nor past its cutoff. */
  forceAllocate?: boolean;
  /** The admin's "play anyway" decision on an UNDER_STRENGTH slot. */
  ignoreMinimum?: boolean;
  /**
   * The cutoff job settling the slot (tickService.runTick). This, and the
   * "play anyway" decision, are the only times courts are released — never a
   * booking, a withdrawal or an admin's roster change, even after the cutoff.
   */
  finalise?: boolean;
  /** The club's booking window (Admin → Settings); the long-standing default if absent. */
  rules?: BookingRules;
}

export interface ReconcileResult {
  slot: SlotDoc;
  promoted: string[];
  courtChanges: { playerId: string; from: number | null; to: number | null }[];
  released: number;
  underStrength: boolean;
}

function toAllocPlayers(entries: BookingEntry[], rankOf: RankOf): AllocPlayer[] {
  return entries.map((b) => ({
    playerId: b.playerId,
    rank: rankOf(b.playerId),
    bookedAt: b.bookedAt,
    ...(b.pinned && b.court !== null ? { pinnedCourt: b.court } : {}),
  }));
}

/**
 * Bring a slot back to a consistent state after any roster change: fill free seats
 * from the waiting list by best rank fit, then re-run court allocation if the slot
 * is full, already allocated, or past its cutoff.
 *
 * Courts are only ever released when the cutoff job settles the slot (or on the
 * admin's "play anyway" decision), and a release there is permanent — courtCount
 * shrinks — so that a later admin addition cannot re-open a court the club has
 * already cancelled with the venue. A roster change made after the cutoff is not
 * itself that moment: treating it as one released courts on every admin addition
 * to a slot inside its last 24 hours, shrinking a four-court slot to one as soon
 * as its fourth player arrived. That can leave confirmed > capacity, which is legal: capacity governs
 * new bookings only and confirmed players are never evicted. Before the cutoff a
 * re-allocation seats people on fewer courts when the roster has thinned, but
 * leaves courtCount alone: the seats must stay open for the players who would
 * refill them, and the club has nothing to cancel yet.
 */
export function reconcile(
  slot: SlotDoc,
  rankOf: RankOf,
  now: Date,
  options: ReconcileOptions = {},
): ReconcileResult {
  const terminal = slot.status === 'CANCELLED' || slot.status === 'COMPLETED';
  if (terminal) {
    return { slot, promoted: [], courtChanges: [], released: 0, underStrength: false };
  }

  const config = {
    courtCount: slot.courtCount,
    maxPerCourt: slot.maxPerCourt,
    minPerCourt: slot.minPerCourt,
    ignoreMinimum: options.ignoreMinimum,
  };

  // 1. Promote into any free seats — never a player an admin has put on the
  //    waiting list (applyRosterAction's demote). They wait until an admin
  //    confirms them again; otherwise, with nobody else waiting, the seat
  //    they had just freed went straight back to them.
  const promoted = choosePromotions(
    toAllocPlayers(confirmedOf(slot), rankOf),
    toAllocPlayers(waitlistOf(slot).filter((b) => !b.held), rankOf),
    capacityOf(slot),
    config,
  );
  // Consume each promotion once, so a player with a retained dead entry alongside
  // their live one takes exactly one seat rather than two.
  const pending = new Set(promoted);
  let bookings = slot.bookings.map((b) =>
    b.status === 'WAITLISTED' && pending.delete(b.playerId)
      ? { ...b, status: 'CONFIRMED' as const }
      : b,
  );

  let working: SlotDoc = { ...slot, bookings };

  // 2. Decide whether to allocate at all. Courts are grouped as soon as there
  //    are enough players to fill one — the arrangement is provisional until
  //    the cutoff, and re-run on every roster change until then. There is no
  //    separate "full" case: a slot at capacity passed this test long ago.
  const enoughForOneCourt = confirmedOf(working).length >= working.minPerCourt;
  const shouldAllocate =
    options.forceAllocate === true ||
    options.ignoreMinimum === true ||
    working.status === 'ALLOCATED' ||
    working.status === 'UNDER_STRENGTH' ||
    enoughForOneCourt ||
    isAfterCutoff(working, now, options.rules);

  if (!shouldAllocate) {
    // Court numbers left by an earlier, larger roster describe an arrangement
    // that no longer holds, so they go. A pin is not an arrangement but an
    // admin's decision, and applyRosterAction deliberately accepts one before
    // allocation runs (see willAllocate) — clearing it here would discard on
    // the next reconcile exactly what that guard had just accepted.
    const cleared = working.bookings.map((b) =>
      b.court !== null && !b.pinned ? { ...b, court: null } : b,
    );
    return {
      slot: { ...working, bookings: cleared },
      promoted, courtChanges: [], released: 0, underStrength: false,
    };
  }

  const result = allocate(toAllocPlayers(confirmedOf(working), rankOf), config);

  // Keyed by position, not by playerId: a player with a retained dead entry has two
  // entries, and an id-keyed map collapses them into one — reporting a court change
  // for someone who never moved.
  const before = slot.bookings.map((b) => b.court);
  const courtOf = new Map<string, number>();
  for (const court of result.courts) {
    for (const id of court.playerIds) courtOf.set(id, court.court);
  }

  bookings = working.bookings.map((b) =>
    b.status === 'CONFIRMED'
      ? { ...b, court: courtOf.get(b.playerId) ?? null }
      : { ...b, court: null },
  );

  const courtChanges = bookings
    .map((b, index) => ({ playerId: b.playerId, from: before[index] ?? null, to: b.court }))
    .filter((change) => change.from !== change.to);

  // Spec section 5.3: releases can only happen at the cutoff, and are permanent.
  // Before the cutoff the allocator still lays people out on however many courts
  // the current roster justifies — nobody sits on a one-player court — but the
  // reduction is provisional: courtCount is untouched, so capacity never drops
  // below the confirmed count and the seats stay open for the players who would
  // refill them. Nothing is released, so the admins are not told to cancel a court
  // the club still needs.
  //
  // The "play anyway" decision counts as a cutoff decision, but nothing in this
  // module can prove that: `ignoreMinimum` is an option the caller sets. The
  // invariant is enforced at the only route that sets it — decideSlot in
  // routes/admin-roster.ts, which rejects the decision unless the slot it just
  // read is UNDER_STRENGTH. Any new caller that passes ignoreMinimum must carry
  // its own equivalent guard, or it re-opens a permanent pre-cutoff shrink.
  //
  // Settling is that same moment — the cutoff job (`finalise`) or play-anyway —
  // and it is the only one that releases courts. Until a slot has been settled
  // its courts are provisional: they are written to the bookings so everyone can
  // see them, but the slot stays OPEN — which is what keeps dueForCutoff finding
  // it and keeps effectsFor silent.
  //
  // Once settled, the status keeps following the roster — an UNDER_STRENGTH slot
  // that an admin fills becomes ALLOCATED, and the club is told its courts — but
  // nothing more is released: courtCount changes only at the settling itself.
  const settling = options.finalise === true || options.ignoreMinimum === true;
  const settled = working.status === 'ALLOCATED' || working.status === 'UNDER_STRENGTH';
  const released = settling && !result.underStrength ? result.released : 0;
  const keepsAllocatedAt = result.underStrength || (working.status === 'ALLOCATED' && working.allocatedAt !== null);

  working = {
    ...working,
    bookings,
    ...(settling || settled
      ? {
          status: result.underStrength ? ('UNDER_STRENGTH' as const) : ('ALLOCATED' as const),
          allocatedAt: keepsAllocatedAt ? working.allocatedAt : now.toISOString(),
        }
      : {}),
    courtCount: working.courtCount - released,
    courtsReleased: working.courtsReleased + released,
  };

  return {
    slot: working,
    promoted,
    courtChanges: result.underStrength ? [] : courtChanges,
    released,
    underStrength: result.underStrength,
  };
}

export type RosterAction =
  | { kind: 'move'; playerId: string; court: number }
  | { kind: 'swap'; playerA: string; playerB: string }
  | { kind: 'promote'; playerId: string; court?: number }
  | { kind: 'demote'; playerId: string }
  | { kind: 'unpin'; playerId: string }
  | { kind: 'clearPins' }
  | { kind: 'reallocate' };

/**
 * `remove` and `add` are handled by the route rather than here, because each needs
 * the target's email address to notify them. They are part of the wire format, not
 * of this union, so the route parses into RequestedAction and dispatches before
 * reaching here.
 */
export type RequestedAction =
  | RosterAction
  | { kind: 'remove'; playerId: string }
  | { kind: 'add'; playerId: string };

/** Index of a player's CONFIRMED entry, or -1. There is at most one (spec section 6.1). */
function confirmedIndex(slot: SlotDoc, playerId: string): number {
  return slot.bookings.findIndex((b) => b.playerId === playerId && b.status === 'CONFIRMED');
}

/**
 * Rewrite one booking entry, addressed by position.
 *
 * Deliberately not keyed by playerId: a slot can hold a dead WITHDRAWN/REMOVED
 * entry alongside a live one for the same player, and an id-keyed write rewrites
 * both — resurrecting a withdrawal into the roster. The caller has already found
 * the exact entry its guard validated, so it passes that entry's index here and
 * the guard and the write can never disagree.
 */
function patchAt(slot: SlotDoc, index: number, changes: Partial<BookingEntry>): SlotDoc {
  const bookings = [...slot.bookings];
  bookings[index] = { ...bookings[index]!, ...changes };
  return { ...slot, bookings };
}

/**
 * How many of the slot's courts the allocator will actually open for the roster
 * as it now stands. Mirrors allocate()'s `startingCourts`.
 *
 * Not the same as courtCount, and deliberately so: before the cutoff a thinned
 * roster is seated on fewer courts while courtCount stays put (spec section 5.3
 * — releases happen only at the cutoff). An action validated against courtCount
 * alone can therefore name a court that exists on paper but that allocate() will
 * not open, and allocate() silently drops any pin above `courtsOpen` — so the
 * admin gets a 200 for an action that was then discarded.
 */
function courtsOpenFor(slot: SlotDoc, extraConfirmed = 0): number {
  const confirmed = confirmedOf(slot).length + extraConfirmed;
  return Math.max(1, Math.min(slot.courtCount, Math.floor(confirmed / slot.minPerCourt)));
}

/** The ceiling a court may reach given how many players are actually confirmed. */
function maxAllowedFor(slot: SlotDoc): number {
  return Math.max(slot.maxPerCourt, Math.ceil(confirmedOf(slot).length / courtsOpenFor(slot)));
}

/**
 * Will reconcile actually call allocate() once this transition lands? Mirrors
 * reconcile's own `shouldAllocate` test (booking.ts's reconcile, "2. Decide
 * whether to allocate at all"), restricted to the two conditions this function
 * can evaluate: `forceAllocate` and `ignoreMinimum` are never set for a `move`
 * or a `promote` — the one route that calls applyRosterAction (admin-roster.ts)
 * passes `forceAllocate: action.kind === 'reallocate'` and never sets
 * `ignoreMinimum` here — so they are omitted rather than assumed false. If a
 * future caller changes that, this needs to change with it.
 *
 * courtsOpenFor's "N of M courts in use" reading is only a fact about the
 * courts allocate() would open if it ran *right now*. When it isn't going to
 * run at all — a slot with fewer than minPerCourt confirmed, which is the only
 * window left now that allocation begins at one court's worth of players —
 * that reading is merely provisional and must not block an admin's advance
 * pin; the pin sits stored and inert until reconcile actually allocates, at
 * which point it is judged against the roster as it stands then (see
 * reconcile, which for the same reason leaves a pin alone when it clears the
 * courts of a slot that has fallen below the minimum).
 *
 * `extraConfirmed` accounts for a transition — namely promote — that adds a
 * CONFIRMED player to the roster before reconcile ever sees it: reconcile
 * runs allocate() on the POST-transition slot, so the promotion's own +1
 * counts before this check does.
 */
function willAllocate(slot: SlotDoc, now: Date, rules: BookingRules, extraConfirmed = 0): boolean {
  return (
    slot.status === 'ALLOCATED' ||
    slot.status === 'UNDER_STRENGTH' ||
    confirmedOf(slot).length + extraConfirmed >= slot.minPerCourt ||
    isAfterCutoff(slot, now, rules)
  );
}

export function applyRosterAction(
  slot: SlotDoc, action: RosterAction, now: Date, rules: BookingRules = DEFAULT_BOOKING_RULES,
): TransitionResult {
  switch (action.kind) {
    case 'move': {
      if (action.court < 1 || action.court > slot.courtCount) {
        return { error: `this slot has ${slot.courtCount} courts` };
      }
      if (willAllocate(slot, now, rules)) {
        const open = courtsOpenFor(slot);
        if (action.court > open) {
          // Rejected rather than accepted-and-discarded: reconcile's allocate()
          // drops a pin naming a court it has not opened, so accepting this would
          // report success for a move that never happened — and could then email
          // the player about a court change to somewhere else entirely. Gated on
          // willAllocate: when allocation is not going to run at all, "N courts
          // in use" is not yet true of anything and must not block the pin.
          return { error: `only ${open} of this slot's ${slot.courtCount} courts are in use for the current roster` };
        }
      }
      const index = confirmedIndex(slot, action.playerId);
      if (index === -1) {
        return { error: 'that player is not confirmed on this slot' };
      }
      const occupants = slot.bookings.filter(
        (b) => b.status === 'CONFIRMED' && b.court === action.court && b.playerId !== action.playerId,
      ).length;
      if (occupants + 1 > maxAllowedFor(slot)) return { error: MAX_PINS_ERROR };

      return { slot: patchAt(slot, index, { court: action.court, pinned: true }) };
    }

    case 'swap': {
      if (action.playerA === action.playerB) return { error: 'pick two different players' };
      // Two different ids, so these are two different entries — a swap can never
      // collapse onto one booking and overwrite itself.
      const indexA = confirmedIndex(slot, action.playerA);
      const indexB = confirmedIndex(slot, action.playerB);
      if (indexA === -1 || indexB === -1) {
        return { error: 'that player is not confirmed on this slot' };
      }
      const courtA = slot.bookings[indexA]!.court;
      const courtB = slot.bookings[indexB]!.court;

      const swapped = patchAt(
        patchAt(slot, indexA, { court: courtB, pinned: true }),
        indexB,
        { court: courtA, pinned: true },
      );
      return { slot: swapped };
    }

    case 'promote': {
      const index = slot.bookings.findIndex(
        (b) => b.playerId === action.playerId && b.status === 'WAITLISTED',
      );
      if (index === -1) return { error: 'that player is not on the waiting list' };
      if (action.court !== undefined) {
        if (action.court < 1 || action.court > slot.courtCount) {
          return { error: `this slot has ${slot.courtCount} courts` };
        }
        // Same hole move was fixed for (allocation.ts:104 drops a pin naming a
        // court allocate() has not opened) and the same fix: judged against the
        // POST-transition roster (this promotion adds one CONFIRMED player
        // before reconcile ever sees it — extraConfirmed: 1), and only when
        // allocation is actually going to run.
        if (willAllocate(slot, now, rules, 1)) {
          const open = courtsOpenFor(slot, 1);
          if (action.court > open) {
            return { error: `only ${open} of this slot's ${slot.courtCount} courts are in use for the current roster` };
          }
        }
      }
      return {
        slot: patchAt(slot, index, {
          status: 'CONFIRMED',
          held: false,
          ...(action.court !== undefined ? { court: action.court, pinned: true } : {}),
        }),
      };
    }

    case 'demote': {
      const index = confirmedIndex(slot, action.playerId);
      if (index === -1) {
        return { error: 'that player is not confirmed on this slot' };
      }
      // bookedAt is deliberately untouched: a demoted player keeps their queue
      // place. `held` keeps them on the waiting list: reconcile's promotion pass
      // skips them until an admin promotes them again.
      return {
        slot: patchAt(slot, index, { status: 'WAITLISTED', court: null, pinned: false, held: true }),
      };
    }

    case 'unpin': {
      // Only a confirmed entry can hold a pin — release and demote both clear
      // it — so that is the one to address. The court is left as it is:
      // reconcile re-runs the allocator next, and where the player lands is
      // its call from here.
      const index = confirmedIndex(slot, action.playerId);
      if (index === -1) {
        return { error: 'that player is not confirmed on this slot' };
      }
      return { slot: patchAt(slot, index, { pinned: false }) };
    }

    case 'clearPins':
      return { slot: { ...slot, bookings: slot.bookings.map((b) => ({ ...b, pinned: false })) } };

    case 'reallocate':
      return { slot };
  }
}
