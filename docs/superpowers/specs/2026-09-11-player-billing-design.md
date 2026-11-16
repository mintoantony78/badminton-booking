# Player Billing — Design

**Date:** 2026-09-11
**Extends:** `docs/superpowers/specs/2026-09-04-badminton-booking-design.md`.
Everything there stands, except two additions to existing things: a `free`
flag on a slot (§3.3) and a second reason a member cannot be deleted (§6.6).

## 1. Purpose

The club charges players by the hour for the sessions they play, and for
extras — kit, competition fees, registration. This adds an **account** per
player: the hours they have played, priced at the hourly rate in force on each
session's date, plus any extra items, minus what they have paid. The result is
what the player owes right now.

Admins set the hourly rate for periods of time, mark sessions free, add items
(to one player or many), and record and correct payments. Every player can see
their own account alongside the playing history they already have.

## 2. Decisions

- **B1.** *Amount due* is a **running balance**: everything ever charged minus
  everything ever paid. Payments are not tied to a period. A statement can be
  narrowed to a date range (§5), which filters its lines and subtotals and
  never changes the balance.
- **B2.** There is **one club-wide hourly rate per period**. A period has a
  `from` date and an optional `to` date, and periods never overlap. Editing a
  period's rate — or its dates — re-prices every session inside it, including
  sessions that were already paid for.
- **B3.** Session charges are **derived, never stored**. They are worked out
  on every read from the slots themselves, so a balance cannot drift from the
  playing history. The only new data are the rate periods, the account lines
  and the free flag.
- **B4.** Only **finished sessions a player *Played*** are charged, using
  history's existing outcome rule (`outcomeOf` in `api/src/domain/history.ts`).
  Withdrew, removed, not promoted and cancelled cost nothing. A session's hours
  are its booked length, `endsAt − startsAt`. "Played" is not attendance —
  nobody registers at the door — and no screen may imply otherwise.
- **B5.** An admin changes what a player owes only by adding an **account
  line**: an item (a charge, or a credit when negative) or a payment. Nobody
  overrides a session's price or types a balance, so the lines under a balance
  always explain it.
- **B6.** An admin can mark a **session free**. Everyone who played it is
  charged £0 for it; their hours still count. Letting *one* player off a
  session is a credit line on their account (B5), not a session setting.
- **B7.** Money is stored as **whole pence** and shown as pounds (£12.50).
- **B8.** An item can be added to **several players at once**. Each player
  gets their own line, which is then edited or deleted independently.
- **B9.** Session billing begins on the **earliest rate period's `from`
  date**: no session before it is read or charged, and with no periods at all
  no session is charged and no hours are counted. Account lines are not
  bounded — an item or payment counts whatever its date, rates or no rates.

## 3. Data

### 3.1 Rate periods — one settings document

A new container `settings` (partition key `/id`) holds a single document with
id `rates`:

```json
{
  "id": "rates",
  "periods": [
    { "id": "rate_7f3a…", "from": "2026-09-01", "to": "2026-12-31", "pencePerHour": 500, "note": "Autumn term" },
    { "id": "rate_c21e…", "from": "2027-01-01", "to": null,         "pencePerHour": 600, "note": "" }
  ],
  "updatedBy": "p_admin",
  "updatedAt": "2026-09-11T10:00:00.000Z"
}
```

- `from` and `to` are **London calendar dates** (`YYYY-MM-DD`), both
  inclusive, following the existing rule that week arithmetic runs on London
  dates as plain strings. `to: null` means "until further notice".
- `pencePerHour` is a whole number, zero or more. A period's `id` is
  `rate_<uuid>`, chosen by the server when the period is added.
- No two periods may share a date; an edited period is checked against every
  other period, never against its own old dates. Adjacent periods are fine (`to:
  2026-12-31`, then `from: 2027-01-01`). An open-ended period overlaps
  everything after its `from`, so a later period needs the earlier one's `to`
  set first — and the refusal says so (*set an end date on the period from
  1 Sept first*).
- All periods live in **one document** so that the overlap check and the write
  happen under one `If-Match` (`withEtagRetry`). Two admins cannot interleave
  overlapping periods. A club has a handful of periods, so the document stays
  small.

### 3.2 Account lines

A new container `accountLines` (partition key `/playerId`), one document per
line:

```json
{
  "id": "line_0b9e…",
  "playerId": "p_bo",
  "kind": "ITEM",
  "date": "2026-09-11",
  "amountPence": 1500,
  "label": "Club t-shirt",
  "method": null,
  "note": "",
  "batchId": null,
  "createdBy": "p_admin",
  "createdAt": "2026-09-11T10:00:00.000Z",
  "updatedBy": null,
  "updatedAt": null
}
```

| Field | `ITEM` | `PAYMENT` |
|---|---|---|
| `amountPence` | any whole number except 0; negative is a credit | whole number above 0 |
| `label` | required, at most 80 characters | `null` |
| `method` | `null` | `CASH`, `BANK_TRANSFER`, `CARD` or `OTHER` |
| `date` | when the charge applies | when the money was received |

- `note` is optional, at most 500 characters.
- A line's `kind` and `playerId` never change; a line on the wrong player is
  deleted and re-added.
- Deleting a line removes it outright. An edit records who made it and when
  (`updatedBy`, `updatedAt`); the earlier values are not kept (§11).
- Ids: a single line is `line_<uuid>`. A bulk item's line is
  `<batchId>_<playerId>`, where `batchId` is generated by the client once per
  submission — so resending the same submission can only create the lines that
  are missing (§7.3). Because it becomes part of a document id, `batchId` must
  be `batch_` followed by 8 to 64 letters, digits or hyphens; anything else is
  refused. It is an idempotency key, not a fingerprint: the server does not
  compare a resent submission's contents, so the screen makes a fresh
  `batchId` for every new submission and reuses one only to resend.

### 3.3 Free sessions

`SlotDoc` gains `free?: boolean`. Absent or `false` means the session is
charged, so existing slots need no migration. It is set on create or later,
and changing it — even after the session has ended — re-prices that session
for everyone who played it.

## 4. The calculation

A new pure module, `api/src/domain/billing.ts`, under the same purity rule as
the rest of `domain/` (no Cosmos, no `node:*`, no `infra/` or `services/`):

```
billingStart(periods)   = the earliest period.from, or none

for each slot with endsAt < now and londonDay(startsAt) >= billingStart:
  for each booking entry where outcomeOf(slot, entry) = PLAYED:
    hours = (endsAt − startsAt) in hours
    date  = londonDay(startsAt)
    if slot.free                          → pricing FREE,    amount 0
    else if a period contains date        → pricing RATE,    amount round(hours × pencePerHour)
    else                                  → pricing NO_RATE, amount 0

balance = Σ session amounts + Σ ITEM amounts − Σ PAYMENT amounts
```

- Each session is rounded to the penny on its own (half up), so the rows of a
  statement, across all of its pages, always add up to its totals.
- A positive balance is owed, a negative one is credit, zero is paid up.
- `londonDay` is the existing London calendar conversion in `week.ts`, reused
  rather than rewritten, so a session starting at 00:30 BST on a period's first
  day belongs to that day. The slot query's lower bound is
  `londonMidnight(billingStart)`, from the same module.
- With no periods there is no billing start: no session is charged and no
  hours are counted (B9), but items and payments still make up the balance.
  The Members list shows **—** for Hours there, with a hint to set a rate,
  while Due still shows whatever the lines add up to.
- Because charges are derived (B3), anything that changes history changes
  them: editing a finished slot's times re-prices it, and removing a player
  from a finished slot, or cancelling one after it ended, leaves it uncharged
  for them — the charge follows the outcome history reports.

## 5. API

Admin routes sit under `/api/manage` and require an approved admin, like every
other admin route.

| Method | Route | Does |
|---|---|---|
| GET | `/manage/rates` | The periods, oldest first. |
| POST | `/manage/rates` | Adds a period, or updates one when `id` is given. Refuses an overlap (naming the period it clashes with), `to` before `from`, or a negative rate. |
| DELETE | `/manage/rates/{id}` | Removes a period. |
| GET | `/manage/accounts` | One summary row per member (below), from a single pass over the slots. |
| GET | `/manage/accounts/{playerId}` | That player's statement. |
| POST | `/manage/accounts/lines` | Adds an item to one or more players, or a payment for one player. |
| PATCH | `/manage/accounts/{playerId}/lines/{lineId}` | Edits a line's date, amount, label or method, and note. |
| DELETE | `/manage/accounts/{playerId}/lines/{lineId}` | Deletes a line. |
| GET | `/me/account` | The signed-in player's own statement. |

The existing `POST /manage/slots` and `PATCH /manage/slots/{id}` accept
`free: boolean` (anything else is refused; create defaults to `false`).
`editSlot` is a plain guarded write that never runs `reconcile`, so toggling
`free` — on a finished slot too — moves no courts and sends no email.

`/me/account` answers **any signed-in player, whatever their status** — it is
guarded by `requirePlayer`, as `/api/me` is, not `requireApproved`. A
deactivated member may still owe money and must be able to see it. (Only
while a sign-in from before deactivation is still valid — up to 30 days:
sign-in links are not sent to deactivated members, and changing that is a
separate decision.) The slot routes and `/me/history` keep refusing them as
they do today; the statement's session rows carry the date, venue and hours
of each charged session, so the account stands on its own. It only ever
returns the caller's own lines.

**Summary row:** `{ playerId, hours, sessionPence, itemPence, paymentPence,
balancePence, noRateSessions }`.

**Statement:** the balance and totals over everything, plus one page of lines,
25 to a page as history pages are. Lines are ordered newest date first; on the
same date sessions come before items and items before payments, then the
latest start or creation first, then by id — a total order, so no line moves
between pages when the list is re-read. Both statement routes take optional
`from` and `to` dates (`YYYY-MM-DD`, both or neither, as history's routes do):
the lines are then those dated in the range, and `range` carries the hours and
pence for the range alone. The balance is always the whole account's. The
range is parsed by history's rules but without their 366-day cap, which exists
to bound a query this route runs regardless (`parseRange` takes the cap as a
parameter).

```
{ billingStart, balancePence, hours, sessionPence, itemPence, paymentPence,
  range: { from, to, hours, sessionPence, itemPence, paymentPence } | null,
  page, pageCount, total,
  lines: [
    { type: SESSION, date, slotId, venueName, hours, pricing: RATE | FREE | NO_RATE, pencePerHour, amountPence },
    { type: ITEM,    id, date, label, amountPence, note, createdBy, createdAt, updatedBy, updatedAt },
    { type: PAYMENT, id, date, method, amountPence, note, createdBy, createdAt, updatedBy, updatedAt }
  ] }
```

**Adding lines.** An item is `{ kind: ITEM, playerIds: [...], batchId, date,
amountPence, label, note }` with one or more players. A payment is `{ kind:
PAYMENT, playerId, date, amountPence, method, note }` for exactly one. Every
player must exist; items may go to a member of any status (a deactivated
member can still owe a fee), though the screens offer approved members.

## 6. Screens

### 6.1 Admin — Members list

Two new columns, **Hours** and **Due**, filled from `/manage/accounts` loaded
alongside the member list. Due is red when owed, green when in credit, plain
when zero. Hours reads **—** until a rate period exists; Due always shows the
balance, which items and payments make up even before any rate is set.

### 6.2 Admin — the member popup's Account tab

A third tab beside *Details* and *Playing history*, shown, like them, only for
a member who already exists:

- The balance, then **Add item** and **Record payment**, each opening a small
  form in the same popup. *Add item* takes the §6.3 item fields for this one
  player; *Record payment* takes the date (today by default), amount, method
  and note.
- The statement, paged, with *From* and *To* dates as on *History* (empty
  means the whole account). Item and payment rows have **Edit** and **Delete**
  (Delete asks first). Session rows are read-only and show their hours, the
  rate used, and *Free session* or *No rate set* where that applies.

### 6.3 Admin — Rates & fees

A new admin section, `/admin/rates`, on the admin bar after *Venues &
categories*:

- **Rate periods:** a table of from, to, £ per hour and note, with *Add rate*,
  *Edit* and *Delete*. Deleting warns that its sessions will show *No rate
  set*.
- **Add an item to several players:** label, amount, charge or credit, date,
  note, and a searchable checklist of approved members with *Select all*. One
  submission, one `batchId`.

### 6.4 Admin — sessions

The *Create slot* form gains a **Free session** checkbox. Each roster page
gains a **Free session** toggle beside *Reallocate* and *Clear pins*.

### 6.5 Player — Account

A new **Account** link in the nav opens `/account` for every signed-in member,
whatever their status. Today the app shows a member who is not approved only
their status page, on every path; `/account` is routed before that check, and
the status page gains a link to it, so a deactivated member who still owes
money can actually reach what `/me/account` lets them see. (Only while a
sign-in from before deactivation is still valid — up to 30 days: sign-in
links are not sent to deactivated members, and changing that is a separate
decision.) The page shows the balance in words —
*You owe £24.00*, *You are £5.00 in credit* or *All paid up* — then the
statement, paged and with *From* and *To* dates like *History*. Session rows
show hours and cost; items show their label; payments show how they were paid.
Hours are shown to at most two decimal places, without trailing zeros
(*1.5 h*, *12 h*), here and on every admin screen.

### 6.6 Deleting a member

A member with **any account line** cannot be deleted, just as one with any
booking cannot today: otherwise a member charged a registration fee who never
booked could be deleted along with the debt. Deactivation remains the answer.

## 7. Errors and concurrency

### 7.1 Validation

Every refusal says what is wrong, in the app's existing voice. Amounts reach
the API as whole pence. The screens accept pounds with at most two decimal
places and an optional leading `£` (`12`, `12.5`, `£12.50`), and refuse
anything else — thousands separators, a comma for the decimal point, a third
decimal place — before sending. Dates must be real calendar dates. The field rules are the table in §3.2 and the period rules in
§3.1.

### 7.2 Rate periods

Adding, editing or deleting a period reads the `rates` document, applies the
change, re-checks every overlap, and writes back under `If-Match` through
`withEtagRetry`. A concurrent change forces a re-read and a re-check, never a
blind overwrite. `writeSlot` is the only If-Match writer `infra/cosmos.ts` has
today, so it gains a generic sibling that replaces any document under an etag,
used for `settings` and `accountLines`. When the retries run out,
`ConflictExhausted` says *someone else just changed this booking*; the billing
routes answer that 409 with their own wording (*someone else just changed the
rates* / *this line*) and leave the booking message as it is.

### 7.3 Account lines

- An edit is applied to the latest stored version of the line through
  `withEtagRetry`, not to a copy the admin loaded minutes ago.
- A bulk item cannot be one atomic write, because each player's lines are in
  their own partition. So every player is validated before anything is
  written, and each line's id is `<batchId>_<playerId>`. If the request fails
  part-way and is resent, the lines already written are recognised by their
  ids and skipped: the retry completes the batch and never duplicates it. The
  response lists both the lines created and those already present.

### 7.4 Deleting a rate period

Allowed at any time, after a warning. The sessions it covered become
*No rate set* — visible in every statement and counted in `noRateSessions` —
so the gap is never silent.

## 8. Performance

`/manage/accounts` reads every finished slot since the billing start in one
query, plus every account line in one query, and adds up in memory. A club
holds around 150 sessions a year, so this stays small for years. It is the
same fan-out the club history's 366-day cap exists to bound, and it is bounded
here by the billing start instead, because a running balance needs all of it.
A single player's statement narrows the same query with
`EXISTS (SELECT VALUE b FROM b IN c.bookings WHERE b.playerId = @id)`, so only
that player's slots come back.

If loading the Members list ever becomes noticeably slow, the remedy is
approach B from the design discussion: the tick records a `SESSION` hours line
per player as each slot completes, and pricing still happens on read. That
change is confined to what feeds `billing.ts`; the calculation and every screen
stay as they are. This threshold is recorded in the decisions log.

## 9. Testing

Written test-first, as the rest of the API is.

- **`billing.ts` (pure):** only finished, *Played* entries are charged; hours
  come from the slot's length; the rate is found by London date, including a
  session in the first hour of a period's first day on a clock-change weekend;
  *No rate* and *Free* sessions; per-session rounding; the balance sum; the
  billing start bound, which applies to sessions and never to lines; the
  statement's order; adjacent periods accepted, overlapping ones refused,
  and an open-ended period blocking later ones.
- **Routes:** admin-only access to `/manage/*`; `/me/account` returns only the
  caller's own lines and answers a deactivated member; the `from`/`to` range
  filtering lines and subtotals but never the balance; every validation rule;
  a resent bulk submission creating no duplicates; `free` on create and edit,
  including on a finished slot; the billing 409 wording; the member delete
  guard; a `batchId` of the wrong shape; items and payments counting with no
  rate set and before the billing start; the statement's order holding across
  pages; a statement range longer than 366 days.
- **In the browser**, on the local demo: set a rate and see Hours and Due on
  Members; mark a session free and watch the dues change; bulk-add a fee;
  record, edit and delete a payment; read the player's Account page, and reach
  it as a deactivated member.

## 10. Rollout

- `settings` and `accountLines` join `CONTAINER_SPECS`, so
  `npm run provision` creates them. It is idempotent, locally and on Azure. The
  README's *Provision the Cosmos containers* section, which names seven, is
  updated to nine.
- The seed adds one open-ended rate period, £5 an hour from a fixed
  `2026-01-01`, so the demo shows real dues from the first sign-in and the
  billing start does not move when the seed is re-run on a later day. The seed
  upserts whole documents, so re-running it resets any rate changes made in the
  app — the README says so, as it already does for members.
- The README gains a billing step in the walkthrough, and the decisions log
  records B3's bound and revisit point, the single rates document, and whole
  pence.

## 11. Out of scope

- Emails about money, statements or reminders.
- Taking payments online. Admins record payments by hand.
- Invoices, receipts or PDF statements.
- Different rates by category or venue.
- Changing a charge on one player's individual session other than by a credit
  line (B5, B6).
- A history of changes to a line. The statement always shows the current
  truth; an edit keeps only who last changed it and when.
