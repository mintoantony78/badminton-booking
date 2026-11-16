# Badminton Court Booking System — Design

**Date:** 2026-09-04
**Status:** Approved for planning
**Scope:** Single club, single deployment. Tens to low hundreds of players.

---

## 1. Purpose

A booking system for a badminton club. Approved players book time slots at a
venue. When a slot fills, the system splits the confirmed players across the
slot's courts so that people of similar ability play together, and emails
everyone their court assignment. Players beyond capacity go to a waiting list.

The court allocation is the heart of the system; everything else exists to feed
it a correct roster.

---

## 2. Decisions

Recorded with rationale, because several of these were chosen against a
plausible alternative.

| # | Decision | Rationale |
|---|---|---|
| D1 | Slot capacity is derived: `courtCount × maxPerCourt` | Capacity is a consequence of the physical courts booked, not an independent number to keep in sync. |
| D2 | Rank drives allocation; category is a display label | Admin enters an integer rank per player. Categories (Beginner/Intermediate/Advanced) are admin-defined labels shown on rosters, and never constrain who shares a court. |
| D3 | Booking first guarantees confirmation | A rank-50 player who books first stays confirmed even if every other booker is ranked far away. Rank decides *which court*, never *whether you play*. |
| D4 | Waitlist promotion is by best rank fit, not queue order | When a seat frees, the waitlisted player who makes the courts tightest is promoted. Position #3 may jump #1. |
| D5 | Waitlist position is informational, not a promise | Follows from D4. UI and emails must word it as "currently 3rd in line", never "you are next". |
| D6 | Allocation fires the moment a slot fills; unfilled slots are finalised at a T−24h cutoff | Players find out as early as possible; the cutoff guarantees everyone hears something. |
| D7 | Withdrawal lock and allocation cutoff are the same moment (T−24h) | One rule for players to remember, not two. |
| D8 | `minPerCourt` is hard; a court that cannot reach it is **released** | Under-filled slots shed courts rather than run 1-player courts, and the admin is emailed so the venue booking can be reduced. |
| D9 | `maxPerCourt` is a target, exceeded only to absorb a released court's players | 11 players on a 3×5 slot become 6/5, not 5/5/1. The 6-player court rotates. |
| D10 | Fewer than `minPerCourt` confirmed at cutoff → `UNDER_STRENGTH`, admin decides | The system will not auto-cancel a session someone might still want to run. |
| D11 | Admin manual moves **pin** the moved player; others re-optimise around them | Respects the admin's specific decisions without freezing the whole slot. |
| D12 | Magic-link email login; no passwords | Nothing to store, nothing to leak, and reuses the email pipeline the system needs anyway. |
| D13 | Azure Static Web Apps (free) + managed Functions + Cosmos DB free tier | Free forever at this scale. Cosmos is always warm, unlike Azure SQL's serverless auto-pause. |
| D14 | Scheduled work is driven by a GitHub Actions cron hitting a protected endpoint | SWA managed Functions are HTTP-triggered only. This costs nothing and keeps the logic in one codebase. |
| D15 | Brevo free tier (300 emails/day) for all mail | Comfortably above peak load; free perpetually, not a trial. |

---

## 3. Architecture

```
GitHub repo
  |-- /web    React + Vite SPA  ---------> Azure Static Web Apps (Free)
  |-- /api    Azure Functions (managed)      HTTP routes only
  |-- .github/workflows/cutoff.yml --------> POST /api/cron/tick (hourly)
                                                |
                       Cosmos DB (free tier, 1000 RU/s, 25 GB)
                                                |
                                          Brevo (email)
```

No second Azure resource, no storage account, no queue. Total running cost: £0.

---

## 4. Domain model

Seven Cosmos containers.

### 4.1 `players` — PK `/id`

```jsonc
{
  "id": "p_9f3a…",              // stable guid, never changes
  "email": "asha@example.com",  // lowercased
  "name": "Asha Rao",
  "phone": "+44…",              // optional
  "rank": 2,                    // integer >= 1, 1 = strongest, duplicates allowed
  "categoryId": "cat_adv",      // display label only
  "status": "APPROVED",         // PENDING | APPROVED | REJECTED | DEACTIVATED
  "isAdmin": false,
  "createdAt": "…", "approvedAt": "…", "approvedBy": "p_…"
}
```

`rank` is null while `PENDING`; the admin sets it at approval time. Approval
without a rank is rejected by the API.

### 4.2 `emailIndex` — PK `/email`, `id` = the lowercased email

```jsonc
{ "id": "asha@example.com", "email": "asha@example.com", "playerId": "p_9f3a…" }
```

Cosmos guarantees `id` uniqueness within a partition, so with the email as both
id and partition key, a duplicate registration is impossible by construction.
Cosmos cannot enforce uniqueness across partitions, which is why this container
exists rather than a unique-key policy on `players`.

### 4.3 `categories` — PK `/id`

```jsonc
{ "id": "cat_adv", "name": "Advanced", "sortOrder": 3 }
```

Admin CRUD. Deleting a category in use is refused; the admin must reassign first.

### 4.4 `venues` — PK `/id`

```jsonc
{ "id": "venue-a", "name": "Venue A", "address": "…", "defaultCourtCount": 3 }
```

Admin CRUD. `defaultCourtCount` pre-fills the slot form; the slot stores its own
`courtCount` so changing a venue never rewrites history. Deleting a venue with
future slots is refused.

### 4.5 `slots` — PK `/id`

The aggregate. One read serves an entire roster screen.

```jsonc
{
  "id": "slot_2026-09-08T1900_venue-a",
  "venueId": "venue-a",
  "venueName": "Venue A",               // denormalised so a roster needs one read
  "startsAt": "2026-09-08T18:00:00Z",   // stored UTC, displayed Europe/London
  "endsAt":   "2026-09-08T20:00:00Z",
  "courtCount": 3,                       // reduced permanently when a court is released (§5.3)
  "maxPerCourt": 5,
  "minPerCourt": 4,
  "capacity": 15,                        // ALWAYS computed from the two above, never stored
                                         //   independently; shown here for readability only
  "status": "OPEN",                      // OPEN | ALLOCATED | UNDER_STRENGTH | CANCELLED | COMPLETED
  "allocatedAt": null,                   // timestamp of the MOST RECENT allocation, not the first:
                                         //   ALLOCATED is not terminal (§6.2), so a withdrawal or an
                                         //   admin edit re-runs allocation and re-stamps this

  "courtsReleased": 0,
  "bookings": [
    {
      "playerId": "p_9f3a…",
      "bookedAt": "2026-09-01T10:04:22Z",
      "status": "CONFIRMED",             // CONFIRMED | WAITLISTED | WITHDRAWN | REMOVED
      "court": 1,                        // null until allocated
      "pinned": false,                   // true once an admin placed them by hand
      "withdrawnAt": null,
      "removedBy": null
    }
  ],
  "_etag": "\"0x8D…\""
}
```

`WITHDRAWN` and `REMOVED` entries are retained rather than deleted, giving an
audit trail of who pulled out and when — useful when someone withdraws late
habitually.

Slot ids are deterministic (`slot_<ISO start>_<venue slug>`), which makes the
hourly tick naturally idempotent.

### 4.6 `authTokens` — PK `/id`, Cosmos TTL enabled

```jsonc
{ "id": "<sha256 of the token>", "playerId": "p_…", "ttl": 900 }
{ "id": "rl_<sha256 email>_<hour bucket>", "count": 3, "ttl": 3600 }
```

Magic-link tokens (15-minute TTL, single use) and login rate-limit counters
share this container; Cosmos expires both automatically.

### 4.7 `outbox` — PK `/id`

```jsonc
{
  "id": "eml_…", "template": "SLOT_ALLOCATED", "to": "asha@example.com",
  "payload": { }, "status": "PENDING",     // PENDING | SENT | FAILED
  "attempts": 0, "lastError": null, "createdAt": "…"
}
```

---

## 5. The allocation engine

A pure function in `api/domain/allocation.ts`. No I/O, no clock, no randomness.

```ts
allocate(
  players: { playerId: string; rank: number; bookedAt: string; pinnedCourt?: number }[],
  config: {
    courtCount: number;
    maxPerCourt: number;
    minPerCourt: number;
    ignoreMinimum?: boolean;   // set only by the admin's "play anyway" decision
  }
): {
  courts: { court: number; playerIds: string[] }[];
  released: number;
  underStrength: boolean;
  totalSpread: number;         // the DP's objective value; §5.5 scores candidates on it
}
```

**Validation.** `minPerCourt <= maxPerCourt` and `courtCount >= 1` are enforced
when a slot is created or edited. The allocator assumes them; §5.1 step 6 is
incorrect if `minPerCourt > maxPerCourt`.

### 5.1 Steps

1. `n = players.length`.
2. `courtsOpen = min(courtCount, floor(n / minPerCourt))`, or `1` when
   `ignoreMinimum` is set and `n >= 1`.
3. If `courtsOpen === 0` → return `{ courts: [], released: courtCount, underStrength: true, totalSpread: 0 }`.
4. `released = courtCount − courtsOpen`.
5. Sort by `(rank asc, bookedAt asc, playerId asc)`. The tie-breakers make the
   output deterministic, which the tests depend on.
6. `maxAllowed = max(maxPerCourt, ceil(n / courtsOpen))` — this is the only
   route by which a court exceeds `maxPerCourt` (D9).
7. Partition the sorted list into `courtsOpen` **contiguous** groups, each of
   size within `[minPerCourt, maxAllowed]`, minimising total rank spread.
8. Court 1 holds the strongest players, ascending from there.

### 5.2 Why contiguous, and why the DP is optimal

Any grouping that minimises total spread is contiguous in rank order: if two
groups interleave, swapping the offending pair across the boundary cannot
increase either group's spread. So the optimum is reachable purely by choosing
cut points, and a group's spread collapses to `rank[end] − rank[start]`.

```
dp[i][k] = min total spread of the first i players in k groups
dp[0][0] = 0
dp[i][k] = min over j, where (i − j) is within [minPerCourt, maxAllowed], of
             dp[j][k−1] + (rank[i−1] − rank[j])
answer = dp[n][courtsOpen], cut points reconstructed by back-pointer
```

`O(n² · k)` — microseconds for n ≤ 30.

**Tie-break.** Where two partitions have equal total spread, prefer the one with
lower size imbalance (sum of squared deviation from `n / courtsOpen`). Group
sizes are otherwise left free on purpose: for ranks
`[1,2,3,4,50,51,52,53,54,55,56]` the right answer is 4/7, not a tidy 6/5.

### 5.3 Worked examples (`courtCount 3, maxPerCourt 5, minPerCourt 4`)

| Confirmed | Courts open | Sizes | Released |
|---|---|---|---|
| 15 | 3 | 5 / 5 / 5 | 0 |
| 13 | 3 | 5 / 4 / 4 | 0 |
| 12 | 3 | 4 / 4 / 4 | 0 |
| 11 | 2 | 6 / 5 | 1 |
| 8  | 2 | 4 / 4 | 1 |
| 7  | 1 | 7 | 2 |
| 5  | 1 | 5 | 2 |
| 3  | 0 | — (`UNDER_STRENGTH`) | 3 |

Sizes shown are the balanced tie-break outcome; the DP may choose different
sizes within `[minPerCourt, maxAllowed]` when the ranks justify it.

**Releases can only happen at the cutoff, and are permanent.** This is enforced,
not merely expected: `reconcile` shrinks `courtCount` and signals
`COURTS_RELEASED` only when the slot is past its cutoff, or when an admin has
explicitly answered an `UNDER_STRENGTH` slot with `playAnyway`. A pre-cutoff
re-allocation — which §6.2 mandates whenever a withdrawal or admin edit lands on
an `ALLOCATED` slot — still seats players sensibly across the open courts, but
never destroys a court.

The distinction is load-bearing. Without it, four withdrawals from a slot five
weeks out permanently shrink it, email the admins to cancel a court while there
is still a week for the seats to refill, and drop capacity below the confirmed
count — so every later booking is waitlisted and can never be promoted. The
system would refuse the exact bookings that would have justified keeping the
court.

`playAnyway` is accepted **only** on a slot whose status is `UNDER_STRENGTH`.
That decision answers "too few players signed up — play anyway?" and is
meaningless on any other slot; accepting it elsewhere would reopen the same
pre-cutoff collapse through a different door.

Two properties that matter operationally:

- A slot that *fills* never releases a court, for an independent reason. At
  fill-time allocation `n = capacity = courtCount × maxPerCourt`, so
  `floor(n / minPerCourt) >= courtCount` whenever `maxPerCourt >= minPerCourt`
  (guaranteed by the validation above). `courtsOpen` therefore always equals
  `courtCount` and `released` is always 0.
- Once a cutoff allocation releases courts, the slot's `courtCount` is
  **reduced to `courtsOpen`** and `courtsReleased` accumulated. Without this, a
  later admin addition would raise `courtsOpen` again and silently re-open a
  court the admin has already cancelled with the venue — the system would be
  assigning players to a court the club no longer has.

Reducing `courtCount` also reduces derived capacity, which may leave
`confirmed > capacity`. That is legal and expected after a release: capacity
governs *new* bookings only, and no player booking is possible after the cutoff.
Confirmed players are never evicted to satisfy a shrunken capacity.

### 5.4 Allocation with pins (D11)

When any booking has `pinned: true`, the pure DP no longer applies, because
pinned players are fixed to specific courts.

1. Run the DP **ignoring pins** to obtain target sizes `s1 … sk`.
2. Seat pinned players on their courts. If a court holds more pins than its
   target size, grow that court by one and shrink the largest other court that
   is still above `minPerCourt`, repeating until every court's size covers its
   pins.
3. If step 2 cannot converge — no court can be shrunk without dropping below
   `minPerCourt` — decrement `courtsOpen` and restart from step 1. This
   terminates: at `courtsOpen = 1` every player is on one court, `maxAllowed`
   grows to `n`, and the arrangement is trivially feasible.
4. Assign the remaining players in rank order to courts in court order — court 1
   takes the lowest ranks — filling each court's remaining seats.

Step 3 is not hypothetical. With `courtCount 3, min 4, max 5`, 12 confirmed and
6 players pinned to court 1, the target sizes 4/4/4 cannot absorb the pins and no
shrink is legal: the only feasible arrangement is two courts of 6. Dropping a
court is the correct answer, and it emits the usual `COURTS_RELEASED` notice.

**Guard.** The `move` and `swap` actions reject a placement that would put more
than `maxAllowed` players on one court, so the admin gets an error at the moment
they try it rather than a surprise court release later.

Deterministic and always feasible, but **not provably minimal-spread**. This is
an accepted, documented degradation: the admin asked for a specific placement,
so the allocator honours it and does its best around it. The admin console
offers **Clear pins** to return to a fully optimal allocation.

### 5.5 Best rank fit, defined exactly (D4)

When a seat frees and the waiting list is non-empty:

```
while confirmedCount < capacity and waitlist is non-empty:
    for each waitlisted candidate c:
        score(c) = allocate(confirmed + c).totalSpread
    promote argmin score(c), ties broken by earliest bookedAt
```

The loop matters: an admin removing three people, or two withdrawals landing in
the same tick, frees more than one seat and every one of them must be refilled.
Each iteration re-scores, because promoting one candidate changes which
remaining candidate fits best.

Because `allocate` runs in microseconds on a roster this size, brute force over
every candidate *is* the optimal answer rather than a heuristic. The same rule
applies whether or not the slot has been allocated yet, so there is one
promotion rule, not two.

---

## 6. Booking lifecycle

### 6.1 Rules

- Only `APPROVED` players may book.
- A player holds at most one live booking (`CONFIRMED` or `WAITLISTED`) per slot.
  A player who withdrew may re-book; they receive a fresh `bookedAt` and take
  their place at the back.
- Booking is `CONFIRMED` while live confirmed count `< capacity`, otherwise
  `WAITLISTED`.
- Players may not book or withdraw after the cutoff (`startsAt − 24h`). The
  admin can still add or remove people.
- **Amended 2026-09-06 — an admin may add and delete members.**
  `POST /api/manage/players` creates a member and approves them in one
  request, claiming the address through the same registration path a sign-up
  takes. `DELETE /api/manage/players/{id}` removes a member and their claim on
  the address, and is refused for anyone who holds a booking entry on any slot
  — history reads by name, so the record wins over the deletion; deactivation
  covers that case. An admin cannot delete their own account, the same way
  they cannot already reject or deactivate it.
- **Amended 2026-09-06 — the booking window opens as well as closes.** The
  club week runs Saturday to Friday in Europe/London, and a week's slots open
  for booking 24 hours before that week starts, i.e. at 00:00 on the Friday
  the previous week ends. A booking before that is refused with the day it
  opens. A member also *sees* only two weeks — the one in progress and the
  next — while an admin sees the whole calendar. The cutoff above is
  unchanged: it is still the other end of the same window.
- The admin can always act, including after the cutoff.
- **Editing a slot never evicts a confirmed player.** If the admin reduces
  `courtCount` or `maxPerCourt` so that capacity falls below the confirmed
  count, the edit is accepted, no one is demoted, and the slot simply takes no
  further bookings until withdrawals bring it back under capacity. The admin is
  shown the consequence before confirming, and may demote people by hand if
  they actually want the roster cut.

**Waitlist position** is the player's 1-based index among `WAITLISTED` bookings
ordered by `bookedAt` ascending. It is displayed and emailed purely as a measure
of how many people are ahead in the queue; by D4 it does **not** determine who is
promoted, and the UI and email copy must not imply otherwise.

**Admin `demote`** moves a `CONFIRMED` player to `WAITLISTED` with their original
`bookedAt` preserved, so they keep their place in the queue rather than being sent
to the back. `demote` does not pin anyone; `promote` pins the promoted player to
the court the admin dropped them on, if one was specified, and otherwise leaves
placement to the allocator.

### 6.2 Slot status transitions

```
OPEN ──confirmed reaches capacity──────────> ALLOCATED
OPEN ──cutoff, >= minPerCourt confirmed────> ALLOCATED
OPEN ──cutoff, < minPerCourt confirmed─────> UNDER_STRENGTH
UNDER_STRENGTH ──admin: play anyway────────> ALLOCATED (ignoreMinimum, 1 court)
UNDER_STRENGTH ──admin: cancel─────────────> CANCELLED
UNDER_STRENGTH ──endsAt passes, no decision> CANCELLED
ALLOCATED ──endsAt passes──────────────────> COMPLETED
any ──admin cancels────────────────────────> CANCELLED
```

`ALLOCATED` is not terminal — withdrawals and admin edits re-run allocation on
an already-allocated slot.

**Amended 2026-09-06 — courts are grouped as soon as one court's worth of
players has booked.** Allocation runs from `confirmed >= minPerCourt` rather
than only at capacity or the cutoff, and the arrangement it produces before the
cutoff is provisional: the slot stays `OPEN`, `allocatedAt` stays null, no email
is sent, and a slot falling back below the minimum has its courts cleared.
`ALLOCATED` now means *finalised*, which happens once, at the cutoff or on
`playAnyway`. A player's own booking therefore reads **Booked** until the cutoff
and **Confirmed** after it, derived from the clock rather than stored. Full
detail, including what members see in place of the head-count, is in
`2026-09-06-early-court-allocation-design.md`.

The third `UNDER_STRENGTH` transition exists so an admin who never responds
leaves no slot stuck in a non-terminal state forever. It fires from the hourly
tick and sends `SLOT_CANCELLED` — the session did not happen, and the record
should say so.

### 6.3 Concurrency

Every mutation is: read slot → apply a pure transition in memory → write with
`If-Match: _etag`. On HTTP 412, re-read and retry, up to 5 attempts, then return
409 with "someone else just booked — try again". Two players racing for the last
seat therefore produce exactly one `CONFIRMED` and one `WAITLISTED`, never two
of either.

All capacity and status logic lives in pure functions
(`applyBooking`, `applyWithdrawal`, `applyAdminAction`), so re-running the
transition after a 412 is trivially correct.

---

## 7. Authentication

**Registration.** `POST /api/register { name, email, phone? }` emails the admins
and creates two documents **in this order**:

1. the `emailIndex` entry, with a plain create that fails on conflict;
2. the `PENDING` player.

The order is the point. Writing the player first and the index second means two
simultaneous registrations for the same address both create players, the second
index write 409s, and a stranded player document is left behind. Claiming the
index first makes the loser fail before it has written anything. If step 2 fails,
the index entry is deleted to release the address.

A pending player can log in and sees "awaiting approval", but cannot book.

**Login.** `POST /api/auth/request-link { email }` always returns 200, whether
or not the email is known, so the endpoint cannot be used to enumerate members.
If the email resolves **to a player in `PENDING` or `APPROVED`**, 32 random bytes
are generated; only the SHA-256 is stored in `authTokens` with a 15-minute TTL,
and the raw token goes out in the link. `REJECTED` and `DEACTIVATED` players get
the same 200 and no email — the response must not distinguish them from an
unknown address. Rate limit: 5 requests per email per hour.

`GET /api/auth/callback?token=…` hashes the token, looks it up, **deletes it
(single use)**, and sets a signed cookie: HS256 JWT, 30 days, `httpOnly`,
`Secure`, `SameSite=Lax`.

**Authorisation.** Every authenticated request re-reads the player document
rather than trusting cookie claims — one point read, and it means revoking an
admin or deactivating a player takes effect immediately instead of in 30 days.

**First admin.** An `ADMIN_EMAILS` app setting lists bootstrap addresses;
registration from one of them is auto-approved with `isAdmin: true`. Without
this there is nobody to approve the first account.

---

## 8. API surface

### Player

| Method | Route | Notes |
|---|---|---|
| POST | `/api/register` | Creates `PENDING` player. |
| POST | `/api/auth/request-link` | Always 200. Rate limited. |
| GET  | `/api/auth/callback` | Single-use token → session cookie. |
| POST | `/api/auth/logout` | Clears cookie. |
| GET  | `/api/me` | Profile, status, rank, category. |
| GET  | `/api/slots` | Upcoming slots with confirmed/capacity and waiting count. |
| GET  | `/api/slots/{id}` | Detail. Once allocated, the caller sees their own court's players (names + ranks) only. |
| POST | `/api/slots/{id}/book` | Returns `CONFIRMED` or `WAITLISTED` + position. |
| DELETE | `/api/slots/{id}/booking` | Refused after cutoff. |
| GET  | `/api/me/bookings` | My upcoming slots, court or waitlist position. |

### Admin (all require `isAdmin`)

| Method | Route | Notes |
|---|---|---|
| GET/POST | `/api/manage/players`, `/api/manage/players/{id}` | List, approve (rank + category required), reject, edit rank/category, deactivate. |
| CRUD | `/api/manage/categories` | Delete refused while in use. |
| CRUD | `/api/manage/venues` | |
| CRUD | `/api/manage/slots` | `courtCount`, `maxPerCourt` (default 5), `minPerCourt` (default 4). |
| GET  | `/api/manage/slots/{id}/roster` | Full roster: courts, waitlist, pins. |
| POST | `/api/manage/slots/{id}/roster/actions` | `move`, `swap`, `remove`, `promote`, `demote`, `clearPins`, `reallocate`. |
| POST | `/api/manage/slots/{id}/decide` | For `UNDER_STRENGTH`: `playAnyway` or `cancel`. |
| POST | `/api/cron/tick` | Shared-secret header, not a user route. |

> **Why `manage`, not `admin`.** The Azure Functions host reserves the
> `admin` route prefix for its own built-in management API and refuses to
> register any function route beginning with it (`The specified route
> conflicts with one or more built in routes.`) — this fails identically on
> a real Azure deployment, not just locally. Do not rename this prefix back
> to `admin`; doing so silently takes every one of these routes offline.

`move` and `swap` set `pinned: true` on the affected players (D11). A `move` or
`promote` naming a court the allocation will not open is **rejected**, not
accepted and silently discarded — but only when that transition will actually
run allocation. On an open, not-yet-full slot no allocation runs, so pinning a
player to a court in advance is stored and honoured when the slot later fills.

**Who may read what.** `GET /api/me` resolves the session to a player and
deliberately applies *no* status check: a `PENDING` player seeing "awaiting
approval" is the route's entire purpose, and a `REJECTED` or `DEACTIVATED` one
is told their own status rather than met with a blank screen. Every other player
route requires `APPROVED`. `GET /api/slots` and `GET /api/slots/{id}` are
included in that: slot detail exposes other members' names and ranks through
court-mates, which is not a deactivated member's to read. The admin roster on
`GET /api/slots/{id}` is attached only when the caller's own guard has vetted
them as an approved admin — the route passes that decision in explicitly rather
than letting a shared helper infer it from an `isAdmin` flag, so revoking an
admin takes effect on the next request rather than when their 30-day cookie
expires (§7).

**Admins as players.** `isAdmin` is a flag on the player document. Admins book
through the ordinary player UI and receive no allocation privilege — their rank
places them like anyone else.

---

## 9. Email

Sent through Brevo's transactional API. SPF and DKIM records on the club domain
are a prerequisite for delivery — magic links landing in spam means players
cannot log in at all.

| Template | Trigger | To |
|---|---|---|
| `MAGIC_LINK` | Login requested | Player (sent inline) |
| `REGISTRATION_RECEIVED` | Registration | Player |
| `REGISTRATION_PENDING` | Registration | Admins |
| `REGISTRATION_APPROVED` / `_REJECTED` | Admin decision | Player |
| `BOOKING_ACK` | Booking created | Player — confirmed, or waitlisted with current position |
| `SLOT_ALLOCATED` | Slot allocated | Every confirmed player: venue, time, **court number, and who is on that court**. Waitlisted players get their current position. |
| `WAITLIST_PROMOTED` | Promoted into a freed seat | Player |
| `COURT_CHANGED` | Re-allocation moved them | Player |
| `WITHDRAWAL_CONFIRMED` | Player withdrew | Player |
| `REMOVED_BY_ADMIN` | Admin removed them | Player |
| `COURTS_RELEASED` | `released > 0` at allocation | Admins — "release the venue booking" |
| `SLOT_UNDER_STRENGTH` | Cutoff with too few players | Admins |
| `SLOT_CANCELLED` | Slot cancelled | All live bookings + admins |

**Re-allocation only emails players whose status or court number actually
changed.** A reshuffle that leaves you on Court 2 sends nothing.

Peak realistic day: ~40 logins + 15 confirmations + a handful of waitlist and
admin mails, roughly 60 against a 300/day allowance.

Wording note (D5): waitlist emails say "you are currently 3rd in line" and
explain that promotion favours the closest rank match, never "you are next".

---

## 10. Scheduled job

`.github/workflows/cutoff.yml` runs hourly and POSTs `/api/cron/tick` with an
`x-cron-secret` header matched against an app setting. Requests without it get
401.

The tick, in order:

1. **Finalise** every `OPEN` slot whose cutoff has passed: run allocation, set
   `ALLOCATED` or `UNDER_STRENGTH`, queue the emails.
2. **Retry** `outbox` entries in `PENDING` or `FAILED` with `attempts < 5`.
3. **Complete** `ALLOCATED` slots whose `endsAt` has passed, and **cancel**
   `UNDER_STRENGTH` slots whose `endsAt` has passed without an admin decision.

Every step is idempotent, so a duplicated or missed run is harmless. Hourly
granularity is sufficient for a cutoff measured in hours; the practical effect
is that a slot is finalised within an hour of T−24h.

---

## 11. Failure handling

- **Email must never roll back a booking.** State commits to Cosmos first; the
  notification is then written to `outbox` and dispatched. A Brevo outage leaves
  the booking correct and the email retried by the next tick. Magic links are
  the deliberate exception — sent inline so the player sees a real error rather
  than waiting silently for a mail that failed.
- **ETag exhaustion** — 5 retries, then 409 "someone else just booked, try
  again". At club concurrency this should effectively never fire.
- **Cosmos 429** — the SDK's built-in backoff. 1000 RU/s is far beyond this load.
- **Expired or reused magic link** — a friendly "request a new link" page.
- **Allocation infeasible with pins** — it *can* occur (6 players pinned to one
  court of a 4/4/4 arrangement has no legal solution). Section 5.4 step 3
  resolves it by dropping a court and retrying, which always terminates at one
  court. The `move`/`swap` guard stops most cases arising at all.
- **Cosmos free-tier limits** (1000 RU/s, 25 GB) — a slot document is a few KB
  and the club generates a few hundred writes a week; headroom is enormous. If
  it were ever approached, the fix is to archive `COMPLETED` slots.

---

## 12. Testing

The design is arranged so the hard part is pure and therefore cheap to test.

**Allocator — property tests** over generated rosters:

- no court holds fewer than `minPerCourt` unless `ignoreMinimum` was set;
- no court exceeds `maxAllowed`;
- every confirmed player is seated exactly once;
- courts are contiguous in rank order (no pins);
- output is deterministic for identical input;
- `released` equals `courtCount − courtsOpen`;
- **with arbitrary pins, allocation always returns a feasible arrangement** —
  the §5.4 step 3 fallback is exercised, not assumed;
- a fill-time allocation (`n = capacity`) never releases a court.

**Allocator — optimality:** for `n <= 12`, brute-force every legal partition and
assert the DP's total spread equals the true minimum.

**Allocator — worked table:** section 5.3 becomes a table-driven test.

**Promotion:** the D4 scenario — Ivy(15) withdraws from a court of 2/3/10/12
with waitlist Lu(72), Kip(5), Mo(9) — asserts Kip is promoted over Lu.

**Concurrency:** against the Cosmos emulator, fire parallel bookings at the last
seat and assert exactly one `CONFIRMED`.

**Auth:** token single-use, expiry, rate limit, and that `request-link` returns
an identical response for unknown, `REJECTED` and `DEACTIVATED` addresses.

**Registration race:** two concurrent registrations for one email produce exactly
one player and one index entry, with no orphan document.

**Court release durability:** a cutoff release drops `courtCount`, and a later
admin addition does not re-open the released court.

**E2E:** register → approve → book to capacity → allocation email → withdraw →
promotion email.

TDD throughout, per the normal development workflow.

---

## 13. Project structure and deployment

```
/api                       Azure Functions, TypeScript
  domain/                  PURE — no I/O
    allocation.ts          the DP, pins, spread
    booking.ts             applyBooking / applyWithdrawal / applyAdminAction
    rules.ts               cutoff, capacity, eligibility predicates
  routes/                  auth, slots, bookings, admin, cron
  infra/                   cosmos.ts, email.ts, jwt.ts
/web                       React + Vite SPA, mobile-first
  pages/                   slots, my-bookings, register, admin/*
/docs/superpowers/specs/   this document
/.github/workflows/        deploy.yml, cutoff.yml
```

**App settings** (SWA configuration, never committed): `COSMOS_ENDPOINT`,
`COSMOS_KEY`, `BREVO_API_KEY`, `BREVO_SENDER`, `JWT_SECRET`, `CRON_SECRET`,
`ADMIN_EMAILS`, `PUBLIC_BASE_URL`.

**Deployment:** GitHub Actions builds `/web` and `/api` and deploys to Azure
Static Web Apps (Free tier). Cosmos containers are created by an idempotent
`scripts/provision.ts`.

Automatic deployment is currently **disabled** at the club's request, pending a
local demo. Push and pull request run the `test` job only; the `deploy` job and
the hourly `cutoff` schedule are manual-trigger. `deploy.yml` documents exactly
what to change to turn automation back on.

---

## 14. Out of scope

Payments and subscriptions; recurring slot templates; match results and
automatic ranking (ranks are admin-entered by D2); multi-club tenancy; SMS or
push notifications; a native mobile app; calendar (.ics) invitations.

Recorded rather than dismissed: automatic ranking from match results is the most
plausible next feature, and D2 keeps `rank` a single integer on the player
document precisely so a future ranking engine can write to it without touching
the allocator.

---

## 14a. Open questions the build surfaced

These are decisions the spec never made. The code has a defensible behaviour in
each case; none is a defect, and each is cheap to change once decided.

1. **Editing a player's rank does not re-allocate the slots they are booked on.**
   The rank lives in `players`, the court assignment in `slots`, and nothing
   bridges them. Courts stay computed from the old rank until some later event
   re-runs `reconcile` — at which point a batch of `COURT_CHANGED` emails arrives
   with no visible cause. The admin has `reallocate` to force it deliberately.
2. **Deactivating or rejecting a player leaves their future bookings live.** They
   stay `CONFIRMED`, get a court, and receive `SLOT_ALLOCATED`. An admin must
   remove them slot by slot.
3. **An `ALLOCATED` slot that falls under strength clears every court and tells
   no player.** Only admins get `SLOT_UNDER_STRENGTH`. Players whose court just
   vanished from the app hear nothing; there is no template for it.
4. **Admin-initiated cancellation does not notify other admins**, though the
   tick's automatic cancellation does. §9 says both go to "all live bookings +
   admins". Defensible — the acting admin already knows — but the two paths
   should agree.
5. **Pre-cutoff re-allocation is chatty.** Now that a withdrawal no longer shrinks
   the slot, roster churn re-seats players and emails `COURT_CHANGED` each time.
   This is correct, but it interacts with Brevo's 300/day free ceiling; batching
   or suppressing pre-cutoff court churn may be worth it.
6. **`dispatchOutbox`'s unbounded-duplicate corner has no alert wired.** A
   container-level Cosmos write fault after a successful send leaves a row that
   re-sends every tick. The code logs it loudly; nothing in the repo escalates
   that log. An operational alert is the real mitigation.

---

## 15. Standing assumptions

1. All times display in Europe/London; all storage is UTC.
2. Players see the names and ranks of everyone on **their own court**, not the
   whole slot roster.
3. Ranks are integers from 1 (strongest); duplicates are permitted and broken by
   booking time.
4. `maxPerCourt` defaults to 5 and `minPerCourt` to 4, both overridable per slot.
5. One venue per slot; a slot's courts are all at that venue.
6. The club owns a domain with SPF/DKIM configured for Brevo.
