# Early Court Allocation and the Booked/Confirmed Split — Design

**Date:** 2026-09-06
**Amends:** `docs/superpowers/specs/2026-09-04-badminton-booking-design.md`
sections 5.3, 6.2 and 9. Everything not restated here stands.

## 1. Purpose

Courts are grouped by rank the moment a slot has enough players to fill one,
rather than only when it fills to capacity or reaches its cutoff. Players see
the court they are on as soon as it exists, and admins can rearrange it from
that moment. Because a pre-cutoff arrangement is still moving, the club is not
emailed about it, and a player's own booking reads as **Booked** until bookings
close and **Confirmed** afterwards.

## 2. Decisions

- **E1.** Allocation runs as soon as `confirmed >= minPerCourt`. That is the
  slot's own configured minimum — 4 everywhere today, so "allocate at 4" holds
  without hard-coding 4 anywhere.
- **E2.** A pre-cutoff allocation is *provisional*: the slot keeps
  `status: OPEN` and a null `allocatedAt`. `ALLOCATED` now means **finalised**,
  which happens at the cutoff (or on an admin's `playAnyway`) and once only.
- **E3.** No email is sent for a provisional arrangement — not for the first
  grouping, not for a reshuffle, not for an admin's rearrangement. The existing
  allocation emails all fire at finalisation, unchanged.
- **E4.** A slot that drops back below `minPerCourt` before its cutoff loses its
  allocated courts rather than showing a stale grouping. An admin's *pinned*
  placement survives, because it is a decision rather than an allocation. No
  admin is alarmed; `UNDER_STRENGTH` remains a cutoff verdict.
- **E5.** `Booked` versus `Confirmed` is derived from the clock
  (`now >= cutoffAt`), not stored. `BookingStatus.CONFIRMED` is unchanged in the
  data, in history, and in promotion.
- **E6.** Head-counts (`3/8 booked`) leave the player-facing views entirely. A
  player sees their own court and the people on it; how full a slot is reaches
  them only through the states `Full — join waiting list` and `Book`.
- **E7.** A player still sees only their own court. The full grouping stays
  admin-only, as the roster does today.

## 3. When allocation runs

`reconcile` in `api/src/domain/booking.ts` decides this. Its `shouldAllocate`
test becomes true when any of these hold:

```
forceAllocate                      (admin's explicit "re-allocate")
ignoreMinimum                      (admin's "play anyway")
status is ALLOCATED or UNDER_STRENGTH   (already finalised — keep it consistent)
confirmed >= minPerCourt           (NEW — the early trigger, E1)
now >= cutoffAt                    (finalisation)
```

The old `confirmed >= capacity` condition is dropped: a full slot satisfies
`confirmed >= minPerCourt` long before it fills, so the case is already covered.

**When it does not run**, any court number an *unpinned* confirmed booking still
carries is cleared (E4): those numbers came from an allocation that no longer
holds, and showing three players a grouping for courts that will not open is
worse than showing none.

Pinned placements are left exactly as they are. A pin is an admin's decision,
not an allocation, and the only slots this branch can reach are ones with fewer
than `minPerCourt` confirmed — precisely where the existing "advance pin"
behaviour lives: `applyRosterAction` accepts a pin that allocation is not yet
going to act on, and `allocate` honours it when the slot fills. Clearing pins
here would accept that pin and silently discard it on the very next reconcile,
which is the bug the advance-pin guard exists to prevent.

The reachable window for advance pins narrows to a nearly empty slot, since
`willAllocate` is true from the fourth booking. That is the intended trade:
below the threshold there are no courts to rearrange, and from the fourth
booking there are real ones.

**Finalisation** is `now >= cutoffAt || ignoreMinimum`. Only then does
`reconcile` write `status` (`ALLOCATED`, or `UNDER_STRENGTH` when the roster is
short) and `allocatedAt`. Court releases are already gated on exactly this
condition and stay as they are (§5.3 of the base spec).

`allocate()` itself is untouched. So is promotion: seats are refilled by best
rank fit whenever they free, which already happened on every reconcile.

`applyRosterAction`'s `willAllocate` mirrors `shouldAllocate` and must move with
it, or the admin's `move` and `promote` guards go out of step with what
`reconcile` will actually do.

## 4. Slot status transitions

Replaces §6.2 of the base spec:

```
OPEN ──confirmed reaches minPerCourt───────> OPEN, courts assigned (provisional)
OPEN ──confirmed falls below minPerCourt───> OPEN, courts cleared
OPEN ──cutoff, >= minPerCourt confirmed────> ALLOCATED  (final; emails go out)
OPEN ──cutoff, < minPerCourt confirmed─────> UNDER_STRENGTH
UNDER_STRENGTH ──admin: play anyway────────> ALLOCATED (ignoreMinimum, 1 court)
UNDER_STRENGTH ──admin: cancel─────────────> CANCELLED
UNDER_STRENGTH ──endsAt passes, no decision> CANCELLED
ALLOCATED ──endsAt passes──────────────────> COMPLETED
any ──admin cancels────────────────────────> CANCELLED
```

Two consequences worth stating plainly:

- **A slot that fills no longer allocates-and-announces on the spot.** It sits
  full, provisionally grouped, until the cutoff. This is the point of E3: with
  24 hours of withdrawals still possible, the courts a full slot shows are not
  yet the courts it will play.
- **`dueForCutoff` keeps working unchanged.** It selects `status = "OPEN"`, and
  under E2 every slot is still `OPEN` when its cutoff arrives — which is why E2
  chooses "OPEN until final" over a new `PROVISIONAL` status or a parallel
  `finalisedAt` field. Both alternatives leave that query quietly selecting
  nothing, and slots that never finalise.

## 5. Email

`effectsFor` in `api/src/services/slotService.ts` gains one guard: it returns no
emails unless the slot it is describing has finalised
(`status` is `ALLOCATED` or `UNDER_STRENGTH`). Everything downstream of that
guard is unchanged, and each existing trigger keeps its meaning:

| Template | Fires |
|---|---|
| `SLOT_ALLOCATED` | at finalisation, to every confirmed player — `before.status !== 'ALLOCATED' && after.status === 'ALLOCATED'` now identifies exactly that moment |
| `SLOT_ALLOCATED_WAITLISTED` | same moment, to the waiting list |
| `WAITLIST_PROMOTED` | on promotion into a finalised slot |
| `COURT_CHANGED` | on a court move within a finalised slot |
| `COURTS_RELEASED` | with the release, which only finalisation can cause |
| `SLOT_UNDER_STRENGTH` | at finalisation with too few players — unreachable before it, since a short roster no longer allocates |

`BOOKING_ACK`'s "Your court will be emailed once the session is allocated"
becomes "when bookings close", which is now the truth.

Everything a member does before the cutoff — booking, withdrawing, being
reshuffled — and everything an admin does to the arrangement before then sends
nothing. `BOOKING_ACK` and `WITHDRAWAL_CONFIRMED` are unaffected: they are the
player's own receipt, not an announcement about the arrangement.

## 6. Booked versus Confirmed

A live `CONFIRMED` booking is labelled:

- **Booked** while `now < cutoffAt` — the place is held, the court may change.
- **Confirmed** from `cutoffAt` onward — the arrangement is fixed.

Derived in the client from `cutoffAt`, which every slot payload already carries.
It therefore flips on the clock rather than waiting for the hourly tick, and no
document is rewritten to make it happen. `WAITLISTED` is unaffected: a waiting
player reads `Waiting #n` throughout.

Each player-facing state gets its own icon and colour:

| State | Icon | Colour |
|---|---|---|
| `Booked` | `bookmark` (new) | blue — `#8fbcff` on `rgba(59, 130, 246, 0.16)` |
| `Confirmed` | `checkCircle` | green — `var(--ok)` (unchanged) |
| `Waiting #n` | `hourglass` | amber — `var(--warn)` (unchanged) |
| `Book` | `plusCircle` | violet (unchanged) |
| `Full — join waiting list` | `ban` | muted rose — `#e2a8b0` on `rgba(255, 107, 129, 0.10)` |
| `Opens Fri 11 Sep` | `clock` | slate-blue — `#9db2d6` on `rgba(148, 163, 184, 0.14)` |
| `Booking closed` | `lock` | grey (unchanged) |
| `Cancelled` | `xCircle` | red (unchanged) |

Colour never carries meaning alone — every pill states its meaning in words, as
the existing stylesheet comment requires.

## 7. What a player sees

**Slot card.** Date, time, venue, and the state pill. The `n/m booked` row is
removed outright (E6). A player who is on a court gains one row in its place:

```
🏸  Court 2 · Eve, Fay, Gus
```

and nothing shows there otherwise — an unbooked card carries no court row at
all. The pill drops its `— court 2` suffix, since the court has a row of its
own; it keeps the `— short of numbers` suffix for an `UNDER_STRENGTH` slot.

**Slot detail.** The `3 of 8 booked across 2 court(s)` line becomes
`2 courts`. Your own court and the people on it keep their existing panel, with
their ranks, which is already a members-see-their-own-court view. While the slot
is provisional it carries one line — *Courts can still change until bookings
close* — so a provisional court never reads as a promise.

**API.** `capacity` and `confirmed` stay in `slotSummary`: the `Full` pill and
the "available to book" filter are computed from them client-side. They simply
stop being rendered.

`courtMates` changes shape from pre-formatted strings to
`{ name: string; rank: number | null }[]`, so the card can render names alone
while the detail page renders names with ranks. It is added to the rows
`/api/me/bookings` returns, which means that route now loads the players it
needs — one query for the whole response, as `getSlot` already does. The
`courtMates` built for *emails* in `slotService` is a separate list and is
unchanged.

## 8. Admin

No new endpoints. `move`, `swap`, `promote`, `demote`, `clearPins` and
`reallocate` already exist and start working from the fourth booking onward
because `willAllocate` moves with `shouldAllocate` (§3). Pins survive later
re-allocations exactly as they do now, so an admin's arrangement is not undone
by the next player to book — except by E4's clearing, when the roster falls
below the minimum.

Admin views keep their head-counts and the full roster. E6 and E7 restrict what
*members* see, not what admins do.

## 9. Testing

- **`allocation.ts`** is untouched, so its tests are.
- **`booking.test.ts`** — the tests that assert "does not allocate until full"
  invert: allocation now begins at `minPerCourt`. New cases: provisional
  allocation leaves `status: OPEN` and `allocatedAt: null`; dropping below the
  minimum clears allocated courts but leaves a pinned placement standing; the
  cutoff finalises; `playAnyway` finalises.
- **`slotService`/`effectsFor`** — new cases: a provisional allocation queues no
  emails; the same roster finalised queues the full set; a post-cutoff court
  move still emails `COURT_CHANGED`.
- **Roster actions** — `move` and `promote` are accepted on a provisional slot
  and still rejected for a court the allocator will not open. The existing
  advance-pin tests move their fixture below `minPerCourt`, which is where that
  case now lives, and gain one asserting the pin survives a reconcile.
- **Tick** — a slot that has been provisionally grouped is still picked up by
  `dueForCutoff` and finalised, with its emails.
- **Routes** — `/api/me/bookings` returns `courtMates`; `slotSummary` is
  unchanged in shape.
- **Web** — `cardState` returns `booked` before the cutoff and `confirmed`
  after, for the same booking.
- A browser pass over a slot crossing the threshold, the card and detail
  rendering, and the admin arrangement.

## 10. Consequences accepted

- A player's court can change repeatedly and silently before the cutoff. The
  provisional wording carries this; the alternative was an email per reshuffle,
  which the club's 300/day allowance does not survive.
- Full slots announce their courts later than they do today (§4).
