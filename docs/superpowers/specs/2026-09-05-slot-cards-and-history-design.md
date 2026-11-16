# Slot cards and booking history — design

**Date:** 2026-09-05
**Status:** approved, ready for an implementation plan
**Builds on:** `2026-09-04-badminton-booking-design.md`, which remains the
authority on booking, allocation and email behaviour. Nothing here changes any
of it.

---

## 1. Purpose

Two things the club asked for:

1. A player's upcoming slots should read as **cards, one week at a time**, with
   colour telling them at a glance which slots they are confirmed on, which they
   are waiting for, and which are open.
2. Everyone should be able to see **what has already happened** — a player their
   own record, an admin the whole club's, as a table with a date filter.

## 2. What already exists

No data model change is needed, and this section is why.

- `BookingEntry` already carries `bookedAt`, `status`, `court`, `withdrawnAt` and
  `removedBy`. Withdrawn and removed entries are **retained** on the slot rather
  than deleted, so the record of what happened is already complete.
- The scheduled tick already moves a past slot to `COMPLETED`, or to `CANCELLED`
  if it never reached strength. "Past" is therefore a clean predicate:
  `endsAt < now`.
- `GET /api/slots` and `GET /api/me/bookings` already filter on `endsAt >= now`.
  History is the same query with the comparison flipped and a range added.
- A player may legitimately hold **more than one booking entry on the same
  slot** — withdraw, then re-book. Entries are addressed by index, not by player
  id. History therefore emits **one row per entry**, not one per slot.

### 2.1 The partition-key constraint

The `slots` container is partitioned by `/id`, so every slot is its own
partition and every query over slots is already a cross-partition fan-out. That
is true of `listSlots` today; history is no worse in kind. It does mean an
unbounded "all history for all players" query grows with the club's entire
history, which §4.2 bounds with a required date range and a hard cap.

## 3. Decisions

Answered by the club:

| Question | Decision |
|---|---|
| What does "weekly" mean? | A **week navigator** — one Mon–Sun week at a time, defaulting to the current week, with Prev/Next. Not a rolling 7 days, and not an unbounded scrolling list. |
| What does a player's history cover? | **Everything that happened**, including withdrawals and removals, each row labelled with its outcome. |
| How does an admin see the club's history? | **One table**, filtered by date range and optionally by player. |

Taken without asking, and reversible if wrong:

- **History is read-only everywhere.** No admin editing of past records. A
  history screen that can rewrite the past is an audit problem, not a feature.
- **The slot detail page is untouched.** The request was about the list.
- **Outcome codes cross the wire, not display strings.** The API emits
  `PLAYED`, `WITHDREW` and so on; the UI owns the wording. Wording changes then
  never require an API change.

## 4. API

Two new endpoints. Both are read-only projections over past slots.

The admin route sits under `manage/`, not `admin/`: the Functions host reserves
the `admin` prefix and silently refuses to register anything beneath it. See the
prior design document, §8.

### 4.1 `GET /api/me/history`

Guard: `requireApproved` — the same guard as the rest of the player slot
routes, and for the same reason given there.

**Query parameters**

| Name | Required | Default | Meaning |
|---|---|---|---|
| `from` | no | today − 365 days | `YYYY-MM-DD`, inclusive |
| `to` | no | today | `YYYY-MM-DD`, inclusive |

**Response 200**

```json
{
  "from": "2025-09-05",
  "to": "2026-09-05",
  "rows": [
    {
      "slotId": "slot-1",
      "startsAt": "2026-09-02T18:00:00.000Z",
      "endsAt": "2026-09-02T20:00:00.000Z",
      "venueName": "Venue A",
      "bookedAt": "2026-08-20T09:12:00.000Z",
      "outcome": "PLAYED",
      "court": 2
    }
  ]
}
```

Rows are sorted by `startsAt` descending, then `bookedAt` ascending so that a
withdraw-then-rebook pair on one slot reads in the order it happened.

`court` is a number only for `PLAYED`; it is `null` for every other outcome,
because a court number on a slot someone withdrew from is noise.

### 4.2 `GET /api/manage/history`

Guard: `requireAdmin`.

**Query parameters**

| Name | Required | Meaning |
|---|---|---|
| `from` | **yes** | `YYYY-MM-DD`, inclusive |
| `to` | **yes** | `YYYY-MM-DD`, inclusive |
| `playerId` | no | restrict to one player |

The range is **required** here and capped at **366 days**. That cap is the
fan-out bound from §2.1: it is the one place where this feature's cost scales
with the club's whole history, so it is bounded at the edge rather than left to
grow. 366 rather than 365 so that "the last full year" is always expressible.

**Response 200** — as §4.1, with two fields added per row:

```json
{ "playerId": "p-bo", "playerName": "Bo", ... }
```

Rows sort by `startsAt` descending, then `playerName` ascending, then `bookedAt`
ascending.

The player dropdown in the UI is populated from the existing
`GET /api/manage/players`; this endpoint does not duplicate it.

### 4.3 Errors

| Condition | Status | Body |
|---|---|---|
| Not signed in / not approved | 401 / 403 | as the existing guards emit |
| `from` or `to` missing on the admin route | 400 | `{ "error": "from and to are required" }` |
| `from` or `to` not `YYYY-MM-DD` | 400 | `{ "error": "from and to must be YYYY-MM-DD dates" }` |
| `from` after `to` | 400 | `{ "error": "from must not be after to" }` |
| Range exceeds 366 days | 400 | `{ "error": "range must not exceed 366 days" }` |

The same validation applies to the player route when the parameters *are*
supplied; only their absence differs.

### 4.4 The query

```sql
SELECT * FROM c
WHERE c.endsAt < @now
  AND c.startsAt >= @from
  AND c.startsAt <= @to
ORDER BY c.startsAt DESC
```

Two predicates on purpose: `endsAt < now` establishes *pastness*, `startsAt`
bounds the *range*, because the date shown in the table is the slot's start.
Cancelled slots are included — a cancelled session is part of what happened.

Date bounds are interpreted as **UTC day boundaries**: `from` at `T00:00:00.000Z`
and `to` at `T23:59:59.999Z`. The club plays evening slots in Europe/London,
which is at most one hour ahead of UTC, so a London evening never crosses a UTC
day boundary and the simpler interpretation costs nothing. Stated explicitly
here so it is a decision rather than an accident.

## 5. Domain: deriving the outcome

New file `api/src/domain/history.ts`, pure, covered by the existing domain
purity guard.

```ts
export type HistoryOutcome =
  | 'PLAYED' | 'NOT_PROMOTED' | 'WITHDREW' | 'REMOVED' | 'SLOT_CANCELLED';

export function outcomeOf(
  slot: Pick<SlotDoc, 'status'>,
  booking: BookingEntry,
): HistoryOutcome;
```

**Precedence is explicit, because the cases overlap.** First match wins:

| Order | Condition | Outcome | UI wording |
|---|---|---|---|
| 1 | `booking.status === 'WITHDRAWN'` | `WITHDREW` | Withdrew |
| 2 | `booking.status === 'REMOVED'` | `REMOVED` | Removed by admin |
| 3 | `slot.status === 'CANCELLED' \|\| slot.status === 'UNDER_STRENGTH'` | `SLOT_CANCELLED` | Slot cancelled |
| 4 | `booking.status === 'CONFIRMED'` | `PLAYED` | Played — court *N* |
| 5 | `booking.status === 'WAITLISTED'` | `NOT_PROMOTED` | Not promoted |

Two overlaps decided deliberately:

- **Withdrawal outranks cancellation.** If someone withdrew and the slot was
  *later* cancelled, "Withdrew" is the truthful record of what that person did.
  Reporting "Slot cancelled" would credit them with a session they had already
  left. This outranks an `UNDER_STRENGTH` slot too, for the same reason.
- **Removal outranks cancellation**, for the same reason.

`PLAYED` means "still confirmed once the slot was over", which is what this
system can actually know. It is not attendance; nobody registers at the door.
§10 says what that rules out.

`UNDER_STRENGTH` is treated as cancelled, not as a neutral pre-tick state,
because that is what the tick makes it: `terminalStatusFor` in `tickService.ts`
closes a slot still `UNDER_STRENGTH` when it ends as `CANCELLED`, never
`COMPLETED`, since a slot that never reached strength is a session that did
not happen. Row 3 reports that outcome early rather than waiting for the tick
to relabel the slot.

Note that only row 3 consults the slot at all. Of the five `SlotStatus`
values, only `OPEN` and `ALLOCATED` are neutral pre-tick states: a past slot
whose tick has not yet run is still one of those two, and is reported from the
booking's own status exactly as a `COMPLETED` one would be — so history does
not go blank for the minutes between a slot ending and the tick closing it.

## 6. The card view

Replaces the table in `web/pages/slots.js`. The slot **detail** page is
unchanged.

### 6.1 Week navigation

```
‹ Prev        Mon 8 – Sun 14 Sep        Next ›
```

Monday-start weeks, labelled in Europe/London — the timezone the page already
formats in.

**All week grouping is done on London calendar dates as plain strings, never on
instants.** Each slot's London calendar date comes from
`Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' })`, which yields
`YYYY-MM-DD`; the Monday of that ISO week is then found by arithmetic on the
calendar date alone. Doing it this way means no DST transition can shift a slot
into the wrong week, which naive arithmetic on timestamps would do twice a year.

The selected week lives in the URL as `?week=YYYY-MM-DD` (the Monday). It is in
the URL rather than in memory so that opening a slot and pressing Back returns
to the week the player was looking at, and so a week can be linked to. An absent
or unparseable `week` means the current week.

`GET /api/slots` is called once and returns every future slot; weeks are
windowed in the browser. §11 records when that stops being the right call.

### 6.2 The card

Each card shows the date, the time range, the venue, `6/8 booked` (plus
`· 2 waiting` when anyone is waiting), and a state pill. The whole card is the
click target, navigating to the existing slot detail page.

Grid: `repeat(auto-fill, minmax(15rem, 1fr))`, so it reflows to one column on a
phone without a media query.

### 6.3 Colour

One new token, `--warn: #fbbf24`, added beside the existing `--ok`, `--danger`
and `--accent`.

| State | Token | Pill text |
|---|---|---|
| You are confirmed | `--ok` (green) | ● Confirmed — court 2 |
| You are confirmed, slot still under strength | `--ok` (green) | ● Confirmed — court 2 — short of numbers |
| You are on the waiting list | `--warn` (amber) | ● Waiting #2 |
| Open, you have not booked | `--accent` (violet) | Book |
| Full, you have not booked | dim, no accent | Full — join waiting list |
| Slot cancelled | `--danger` (red) | ● Cancelled |

**Colour never carries meaning alone.** Every pill carries text as well, so the
screen still works for a colour-blind reader and in a greyscale screenshot. This
is also why a confirmed booking on a slot still `UNDER_STRENGTH` stays the same
green `confirmed` pill rather than a sixth state: the booking is still
confirmed, and the warning that the slot is short of numbers is carried in the
words appended to the text, not in a colour change. The `SLOT_UNDER_STRENGTH`
email notifies admins only, so this pill is the only channel that tells the
player.

### 6.4 Filters

Two, both applied in the browser over the already-fetched list:

- **Venue** — options derived from the slots in view, plus "All venues".
- **Show** — All / My bookings / Available to book.

Filters are held in memory, not the URL: unlike the chosen week, a filter is a
momentary narrowing that nobody wants to link to.

A week with no slots, or a filter that matches nothing, renders an explicit
message rather than an empty grid — "No slots this week" and "No slots match
these filters" respectively, since the two states have different remedies.

## 7. History screens

### 7.1 Player — `/history`

New route and a new nav link beside "Slots". New file
`web/pages/history.js`.

Columns: **Date · Venue · Outcome · Court**. Two date inputs default to the last
12 months. Changing either refetches.

### 7.2 Admin — `/admin/history`

New route, reached from a link in the admin console. New file
`web/pages/admin-history.js`, deliberately separate from `admin.js`: that file
is already 151 lines composing four sections, and history carries its own filter
state and its own fetch cycle.

Columns: **Date · Player · Venue · Outcome · Court**. Controls: from, to, and a
player dropdown populated from `/api/manage/players`, defaulting to all players
and the last 30 days.

Both tables state the range they are showing, so a screenshot of one is
self-describing.

## 8. Files

**Create**

| File | Responsibility |
|---|---|
| `api/src/domain/history.ts` | `outcomeOf` and the `HistoryOutcome` type. Pure. |
| `api/src/routes/history.ts` | Both endpoints and the shared projection helper. |
| `api/tests/domain/history.test.ts` | `outcomeOf`, all five branches and both overlaps. |
| `api/tests/routes/history.test.ts` | Both handlers: guards, validation, projection, ordering. |
| `web/pages/history.js` | The player's history screen. |
| `web/pages/admin-history.js` | The club-wide history screen. |

Both endpoints share one file because they are the same projection behind two
guards; splitting them would duplicate the row-building code, which is exactly
the kind of duplication the review rubric treats as a defect.

**Modify**

| File | Change |
|---|---|
| `api/src/index.ts` | `import './routes/history.js';` |
| `web/app.js` | Routes for `/history` and `/admin/history`; the History nav link. |
| `web/pages/slots.js` | Table → cards, week navigator, filters. |
| `web/style.css` | Card grid, pills, `--warn`. |

## 9. Testing

**Domain** — `outcomeOf` across all five branches, plus the two overlap cases
that precedence exists to settle: withdrawn-then-cancelled, and
removed-then-cancelled.

**Routes** — following the existing `vi.hoisted` + `vi.mock` pattern in
`api/tests/routes/slots.test.ts`:

- the player route returns only the caller's own rows, and rejects an
  unapproved caller;
- the admin route rejects a non-admin;
- missing `from`/`to`, malformed dates, reversed range and an over-length range
  each return 400 with the message from §4.3;
- a slot carrying two entries for one player (withdraw, then re-book) yields
  **two** rows, in `bookedAt` order — the case that the index-addressing fix in
  the backend exists to make possible;
- `court` is `null` on every non-`PLAYED` row;
- `playerId` filters the admin result.

**Registration** — both routes are verified to actually register in a running
Functions host, not merely to work when their handlers are called directly. The
reserved-`admin`-prefix defect survived sixteen task reviews and a whole-branch
review precisely because every test called handlers directly. A green unit suite
is not evidence that a route exists.

**Browser** — the card view and both tables are checked against the running
demo with real screenshots, as the theme was.

## 10. Out of scope

- **Pagination.** The date cap bounds the result set.
- **CSV or any export.** Nobody asked; a table on screen is the request.
- **Attendance distinct from "confirmed at completion".** The system has no
  door register, so it cannot know who actually turned up. `PLAYED` means what
  §5 says it means, and the UI must not imply more.
- **Any change to how bookings are stored**, to the allocation, or to email.
- **Admin editing of history.**

## 11. Known limits

1. **Every slot query is a cross-partition fan-out** (§2.1). Bounded for now by
   the 366-day cap on the admin route. If the club's history ever makes that
   slow, the cheap next step is to push the range into
   `GET /api/slots` as well and re-fetch per week, which was considered and
   rejected here only because it costs a round trip per Prev/Next for a
   correctness property this scale does not need. A derived, player-partitioned
   read model is the step after that, and is not justified at club scale.
2. **`PLAYED` is a proxy for attendance**, not attendance itself.
3. **The week navigator can page past the end of the data** in either direction
   for ever. It shows "No slots this week" rather than stopping, because a hard
   stop needs a known first and last slot, and that is another query for no real
   gain.
