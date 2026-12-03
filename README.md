# Badminton Court Booking (MySQL)

A booking system for a single badminton club: approved players book time
slots, the API groups confirmed players across courts by rank as soon as
there are enough of them to fill one court, and everyone gets emailed their
court when bookings close.

This is a port of
[badminton-court-booking](https://github.com/mintoaa77-Cool/badminton-court-booking)
from Azure Functions + Cosmos DB to **Node.js (Express) + MySQL**. The
original repository is unchanged. The domain logic (allocation, booking,
billing, history) is carried over as it was, and the web app has been
rewritten in **React** (built with Vite) with the same screens, behaviour and
styling. The first commit in this repository is the untouched original.

Design: `docs/superpowers/specs/2026-09-04-badminton-booking-design.md`
(written for the Cosmos version — the behaviour it specifies still holds;
the storage sections are superseded by `api/db/schema.sql`).

## Quick start: the demo in one command

With **Docker Desktop running** and **Node 20.6+** installed, from the
repository root:

```
npm run demo
```

That starts MySQL, installs dependencies (first run only), creates the
tables, loads the demo data, builds the React app, starts the server at
http://localhost:4280, opens your browser signed in as the club admin, and
prints a one-click sign-in link for every demo member. Ctrl+C stops it.

| Command | What it does |
|---|---|
| `npm run demo` | Start everything and reset the demo data |
| `npm run demo -- --keep-data` | Start everything, keeping what is already in the database |
| `npm run demo -- --fresh` | Delete the database first (also clears sign-in rate limits) |
| `npm run demo -- --no-open` | Don't open a browser |
| `npm run tick` | Run the cutoff job now — delivers queued email to `api/.local/mail/` |

The one-click links use a random key that lasts only while that demo runs.
The sections below describe each step the script automates, for running the
pieces yourself.

## Repository layout

```
/api                 Node 20 + TypeScript + Express — the whole HTTP API,
                     and the server that also serves the built web app.
  src/domain/        Pure business rules. No I/O; a test enforces it.
  src/infra/         MySQL access (db.ts, players.ts, slots.ts, …), auth,
                     email outbox, the route table (http.ts).
  src/services/      Booking, billing, player and cutoff-tick workflows.
  src/routes/        One module per area; each registers its routes.
  src/server.ts      Express app: /api/* plus the SPA with history fallback.
  src/main.ts        Starts the server (and optionally the hourly tick).
  db/schema.sql      The whole MySQL schema (idempotent).
  scripts/           migrate, seed, manage-account.
  server.js          The entry file: loads api/.env and starts the server.
  public/            The built React app, committed (see web/).
/web                 The React app's source (Vite). `npm run build` writes
                     it into api/public; `npm run dev` for hot reload.
  src/main.jsx       Entry point: router and app shell.
  src/App.jsx        Header, nav drawer, session, top-level routes.
  src/pages/         One component per screen; admin/ for the admin area.
  src/components/    Shared pieces: icons, modal, toasts, member picker,
                     statement, history table, page gate.
  src/lib/           API client, data hooks, dates and money helpers.
  src/style.css      All the styling (unchanged from the original).
Dockerfile           One image: the api folder and its dependencies.
docker-compose.yml   Local MySQL 8.4.
.github/workflows/
  ci.yml       Type-check, unit tests, and integration tests against MySQL.
  cutoff.yml   Manual (or, once enabled, hourly) poke of the cutoff endpoint.
```

### How the storage maps

| Cosmos (original) | MySQL (this repo) |
|---|---|
| `players` + `emailIndex` containers and a claim/takeover protocol | `players` table with a `UNIQUE` email — a duplicate registration simply fails its INSERT |
| Slot document with an embedded `bookings` array | `slots` + `bookings` tables (`seq` keeps booking order); read and written together as one aggregate |
| `If-Match` etag + retry on every slot write | `SELECT … FOR UPDATE` inside a transaction; deadlocks retried, then 409 |
| `authTokens` with TTL | `auth_tokens` + `login_rate_limits`, swept by the cutoff tick |
| `settings` document of rate periods | `rate_periods` table, serialised by locking the `settings` row |
| `accountLines`, `outbox`, `categories`, `venues` | tables of the same names |

Emails produced by a slot change are now written to the outbox **in the same
transaction** as the change, so they exist if and only if it committed.

## Run the demo locally

### Prerequisites

- Node 20.6+ (developed on Node 20.20)
- Docker, for MySQL — or any MySQL 8 server you already have

### Set up once

```
docker compose up -d mysql
# wait until `docker ps` shows badminton-mysql as (healthy)

cd api
cp .env.example .env
npm ci
npm run migrate      # creates the tables (idempotent)
npm run seed         # demo players, venue, categories, slots, one rate
```

Using your own MySQL instead of Docker: create an empty database, then put
its connection details in `api/.env` — either `DATABASE_URL=mysql://user:pass@host:3306/dbname`
or the `MYSQL_*` variables. Set `MYSQL_SSL=true` for a server that requires TLS.

`seed` creates nine players (one admin, eight ordinary), three categories —
Advanced, Intermediate and an empty Beginner — and seven slots at Riverside
Sports Hall:

| Slot | Courts | Max per court | Capacity | What it is for |
|---|---|---|---|---|
| Tomorrow, 6pm | 2 | 4 | **8** | Fills exactly, so the two-court rank split appears |
| Tomorrow, 8pm | 1 | 5 | **5** | Overflows, so the waiting list and promotion run |
| End of this week, 7pm | 2 | 4 | **8** | Keeps the current week non-empty even on a Friday. Five players are already confirmed, so it arrives with its courts grouped — book Eze, Hana and Ivo onto it to watch the group split in two. |
| 7 days out | 2 | 4 | **8** | Next week, so its pill reads **Opens Fri …** until that week's booking window opens |
| 14 days out | 1 | 5 | **5** | The week after next — past the two weeks a member may see, so it appears for an admin and for nobody else |
| 6 days ago | 2 | 4 | **8** | Completed, and the source of four history outcomes: played, not promoted, withdrew and removed by admin. Dev appears twice, having withdrawn and re-booked. |
| 13 days ago | 1 | 5 | **5** | Cancelled. Bo reads "Slot cancelled"; Dev, who withdrew first, still reads "Withdrew". |

Seed before 6pm, or tomorrow's 6pm slot is already inside its own 24-hour
cutoff. Re-running `seed` on the same day resets every seeded slot (and its
bookings), every seeded player and the rate — any changes made through the
Admin pages to those are reverted. Re-running it on a later day adds new
slots, because slot ids are derived from the date. It does not touch the
outbox, so run the cutoff tick before re-seeding mid-walkthrough or the email
counts below stop matching. For a completely clean start:

```
docker compose down -v && docker compose up -d mysql
cd api && npm run migrate && npm run seed
```

The seed also sets one hourly rate — £5 an hour from 1 January 2026, with no
end — so the demo shows real dues.

### Run it

The React app is already built (in `api/public`), so starting the API is
enough:

```
cd api
npm run dev          # restarts on API changes
```

Open **http://localhost:4280** — the API under `/api`, the React app at
everything else. Every URL in the walkthrough below assumes this.

**Working on the frontend?** Keep the API running and, in a second terminal,
start Vite for instant reloads:

```
cd web
npm run dev          # http://localhost:5173, proxies /api to :4280
```

Use http://localhost:5173 while you do. Sign-in links point at
`PUBLIC_BASE_URL`, so set it to `http://localhost:5173` in `api/.env` (and
restart the API) for a magic link to land you back in the Vite app; the
session cookie is shared between the two ports either way.

When you are done, run `npm run build` in `web/` and **commit the updated
`api/public`** — that is what gets deployed. CI fails if you forget.

For a production-style run: `npm start` in `api/` — see *Deploying* below.

### Signing in and reading mail

There's no real email in this demo. `EMAIL_TRANSPORT=console` (set in
`api/.env`) makes the API print every message to
the server's terminal and also write it as a `.txt` file under
`api/.local/mail/`. To sign in, request a magic link for one of the seeded
addresses below, then open the newest file in `api/.local/mail/` (or read
the server's terminal) and follow the link inside it.

**Only the magic sign-in link is sent immediately.** Every other
notification — booking confirmation, slot allocation, waitlist promotion,
a court reassignment, a roster removal — is queued to an outbox and only
actually written to `.local/mail/` (or sent) the next time the cutoff tick
runs:

```
curl -X POST http://localhost:4280/api/cron/tick -H "x-cron-secret: local-cron-secret"
```

This is genuinely easy to misread: you sign in, the link arrives instantly,
so it's natural to assume booking a slot will show you an email just as
fast. It won't, until you run the tick above. The walkthrough below calls
out the first point where this matters.

**Sign-in links are rate limited to five per address per hour**, and the
sixth request is dropped in silence — the page still says a link is on its
way, because the endpoint deliberately answers identically whether or not the
address is a member.

Followed in order in a single browser, the walkthrough signs in as
`admin@example.com` **five** times — steps 1, 4 and 8, then again inside 8.4
once Hana's booking has replaced the admin cookie, then step 9 — and as no
player more than three times. Five is exactly the limit, so **the admin has no
margin left**: repeat any admin step within the same clock hour and the next
link is dropped in silence. The cheap way out is to do the *player* bookings
in a private window, which leaves the admin session in your main window intact
and brings the admin down to a single sign-in. See Troubleshooting if a link
stops arriving.

### Seeded accounts

All use the same sign-in flow (request a magic link, no password).

| Email | Rank | Role |
|---|---|---|
| `admin@example.com` | 6 | Admin |
| `bo@example.com` | 2 | Player |
| `cleo@example.com` | 3 | Player |
| `dev@example.com` | 10 | Player |
| `eze@example.com` | 14 | Player |
| `fay@example.com` | 50 | Player |
| `gus@example.com` | 51 | Player |
| `hana@example.com` | 55 | Player |
| `ivo@example.com` | 60 | Player |

Lower rank number is a stronger player; ranks ≤15 land in the "Advanced"
category and the rest in "Intermediate" (see `api/scripts/seed.ts`).

### A scripted walkthrough

Everything below is doable in the browser at http://localhost:4280 — sign in
as each account with a magic link (see above) and use the pages that appear.
Every step names the on-page control to use; the one place you leave the
browser is called out explicitly, along with how to authenticate it.

All admin endpoints are under `/api/manage/...` (a name kept from the
original Azure Functions host, which reserved the `admin` prefix). You
won't type these paths yourself; they're just what the Admin page calls.

Among the seeded slots, tomorrow's **6pm** and **8pm** slots demonstrate different
halves of the system and are used for different steps. Keep them straight:

- the **6pm slot** (2 courts, capacity 8) — filling, **rank-based court
  allocation**, and the admin roster controls;
- the **8pm slot** (1 court, capacity 5) — **overflow**, the waiting list
  and **promotion**.

Both are in the week the demo opens on, which is the point: a member can only
book the week in progress and — from the Friday before it starts — the one
after it. *The booking window* below has the rule.

Every sub-step below says what you should see. If you see something else,
that is a bug, not you misreading the instructions.

#### 1. Sign in as the admin

Sign in as `admin@example.com`. The nav bar gains an **Admin** link (only
admins with an `APPROVED` status see it) — click it. Below the club's own nav
you get the admin bar: **Members**, **Slots**, **Venues & categories** and
**Club history**. It stays on every admin screen, so no section is a place you
have to reverse out of, and it opens on Members — approving and ranking people
is the standing job. Step 13 covers that screen in full.

#### 2. Create a slot (a standalone demonstration)

Open **Slots** and fill in *Venue*, *Starts*, *Ends*, *Courts* and *Max per
court*, then click **Create slot**. The new slot appears in the table below.

This step demonstrates slot creation and nothing else — **the slot you
create here is not used by any later step**, because the form cannot produce
either capacity the walkthrough needs (see the seed table above). Two things
to know: leaving *Starts* or *Ends* blank gets you "Enter both a start and an
end date and time." rather than a submission; and the form has no *Min per
court* field, so the server's default of 4 applies and a *Max per court*
below 4 is rejected with `minPerCourt must not exceed maxPerCourt`.

#### 3. Fill the 6pm slot — this is where rank allocation happens

Sign in as **all eight** non-admin seeded players in turn (`bo`, `cleo`,
`dev`, `eze`, `fay`, `gus`, `hana`, `ivo`) and click the violet **Book** pill
on the **6pm** slot's card. The booking happens on the list — the pill
shows "Booking…", then turns into the blue **Booked** pill, and a toast
in the bottom-right corner reports the result. Opening the slot's own page
and clicking **Book this slot** does the same thing, and is where the court
and court-mates appear.

- The first three come back with "You are booked. Courts are set once 4
  players have booked." — there are not yet enough people for a court.
- The **fourth** booking groups them. From here every player's page reads
  e.g. "You are booked on court 1. Courts can still change until bookings
  close.", their card carries a **Court 1 · …** row naming the people with
  them, and an **On your court** card lists those people with their ranks.
- The **eighth** fills it and splits the roster across both courts, which is
  the arrangement step 4 looks at.

The pill says **Booked**, in blue, rather than *Confirmed* — the courts are
still being re-grouped on every booking and withdrawal. It turns green and
reads **Confirmed** when booking closes, 24 hours before the start.

All eight are needed for the two-court split. Seven is not enough: with a
minimum of 4 per court, seven players justify only one court.

#### 4. See the rank-based split

Sign in as admin → **Admin** → **Slots** → **Roster** on the 6pm slot. The header reads
`8/8 confirmed, 2 court(s), status OPEN` — grouped, but not yet final, which
is what `OPEN` now means — and the **Court** column splits the roster at the
rank gap:

| Court 1 | Court 2 |
|---|---|
| Bo (2), Cleo (3), Dev (10), Eze (14) | Fay (50), Gus (51), Hana (55), Ivo (60) |

This is the behaviour the whole system exists for: the allocator groups
players so that each court's rank spread is as small as it can be, rather
than seating them in booking order.

#### 5. Read the emails

Check `api/.local/mail/` — apart from the sign-in links, nothing has appeared
yet. Run the cutoff tick (this is the one step that has to leave the browser
— there is no button for it anywhere in the UI):

```
curl -X POST http://localhost:4280/api/cron/tick -H "x-cron-secret: local-cron-secret"
```

It is authenticated with the `x-cron-secret` header above, not a session
cookie, so it isn't tied to being signed in as anyone. It answers with a
count of what it sent. **8** new files appear in `api/.local/mail/`: one
`BOOKING_ACK` per booking, and nothing else.

The eight `SLOT_ALLOCATED` emails — the ones naming each player's court and
court-mates — are deliberately not among them. Courts are re-grouped on every
booking, withdrawal and admin move until bookings close, so the club is told
once, at the cutoff, rather than a dozen times before it. For tomorrow's 6pm
slot that cutoff is **6pm today**: leave the demo running past it, run the
tick again, and the allocation emails appear then. Everything the emails
would say is already visible in the app in the meantime.

#### 6. Overflow the 8pm slot

Sign in as six of the same players in turn — `bo`, `cleo`, `dev`, `eze`,
`fay`, `gus` — and book the **8pm** slot from its card as above. Once the
slot fills, the pill on the card reads **Full — join waiting list**; clicking
it joins the list and the pill becomes amber **Waiting #1**.

- The first three get "You are booked. Courts are set once 4 players have
  booked."
- The **fourth** groups the slot's single court, and that player — and the
  fifth — read "You are booked on court 1."
- The **sixth** gets "You are number 1 on the waiting list."

Run the tick again. **6** new files appear: one `BOOKING_ACK` per booking,
including the one that went on the waiting list. As in step 5, the court
emails wait for the cutoff.

#### 7. Withdraw, and watch the promotion

Sign in as `bo` and click **Withdraw** on the 8pm slot's page; it then
reads "You have not booked this slot." Run the tick again. **1** new file: a
`WITHDRAWAL_CONFIRMED` for Bo. Gus is promoted off the waiting list all the
same — sign in as `gus` and open that slot: "You are booked on court 1." His
`WAITLIST_PROMOTED` email, like the court emails, waits for the cutoff.

#### 8. Admin roster control, on the 6pm slot

Sign in as admin → **Admin** → **Slots** → **Roster** on the **6pm** slot. Each row has
a **Status** dropdown (*Confirmed* / *Waiting list*), a *Court* box, a
**Pinned** checkbox and **Remove**; the slot as a whole has **Reallocate** and
**Clear pins**, and **Add player** books any approved member
who is not already on it — by the same rules as their own booking, except that
an admin is not held to the booking window, so it works after the cutoff too.

1. **Pinning keeps a player on their court.** Tick Ivo's **Pinned** box. Ivo
   stays on court 2, now pinned — the allocator will keep him there through
   later reallocations. Unticking the box releases just Ivo; **Clear pins**
   releases every row at once.
2. **The allocator refuses to overfill a court.** Try to move Ivo to court 1
   — type `1` in his *Court* box and press Enter. The page answers "that
   court would hold more players than the maximum allows" and the roster is
   unchanged. That is correct: at 8 of 8 both courts hold exactly the maximum
   of 4, so on *this* slot no cross-court move is possible in either
   direction. (Naming a court that does not exist, e.g. 3, gets "this slot
   has 2 courts".) A move that does go through pins the player as well, so
   their **Pinned** box ticks itself.
3. **Remove, and watch the roster rebalance.** Click **Remove** on Hana's
   row. Seven players can no longer justify two courts of four, so the
   roster immediately folds onto **one** court — the header still says
   `7/8 confirmed, 2 court(s)` because courts are only released at the
   cutoff, but every remaining player is now on court 1. Run the tick:
   **1** new file, a `REMOVED_BY_ADMIN` for Hana. Fay, Gus and Ivo moved
   court and were told nothing, which is the rule from step 5: before the
   cutoff the arrangement is provisional and the club is left in peace.
4. **Re-book, and watch it split again.** Sign in as `hana` and book the
   6pm slot again. She comes back "You are booked on court 2", the roster is
   back to 8 of 8 in the same two rank groups as step 4 (her row now sits
   last, since the roster lists players in booking order), and the tick
   produces **1** more file: her `BOOKING_ACK`.

**Reallocate** deliberately does nothing visible in this step: the slot is
already grouped and nothing is pinned, so re-running the allocator reproduces
the same layout. It exists for the case the walkthrough does not reach —
forcing the allocator over a slot with fewer than four confirmed players,
which it otherwise leaves ungrouped (`shouldAllocate` in
`api/src/domain/booking.ts`).

#### 9. Optional — Demote and Promote, on the 8pm slot

Each row's **Status** dropdown does both: choosing *Waiting list* for a
confirmed player demotes them, and choosing *Confirmed* for a waiting player
promotes them. After step 7 the
8pm slot has nobody waiting, so first sign in as `hana` and book it — she
becomes number 1 on the waiting list. Then, as admin, open its roster:

1. Set **Cleo**'s (rank 3) **Status** to *Waiting list*. Cleo moves to the
   waiting list and Hana takes her place. Note *which* waitlisted player was
   promoted: not the longest-waiting one, but the one that leaves the court's
   rank spread tightest — `{10, 14, 50, 51, 55}` is tighter than
   `{3, 10, 14, 50, 51}`.
2. Set Cleo's **Status** back to *Confirmed*. The header now reads
   `6/5 confirmed`: an admin promotion is a deliberate override and is
   allowed to seat someone above the slot's capacity.

Moving somebody to the waiting list sticks: they stay there, and automatic
promotion passes them over, until an admin sets them back to *Confirmed*.
Their seat goes to whoever else is waiting — or, if nobody is, it simply
stays open.

One admin roster action has no UI control: **`swap`** (trade two players'
courts in one step) exists only as
`POST /api/manage/slots/{id}/roster/actions` with
`{"kind":"swap","playerA":"...","playerB":"..."}` — the roster page wires
every other action but not this one. If you want to try it yourself from a terminal,
note that admin routes authenticate with your **session cookie** (copy the
`session` cookie's value from your browser's dev tools), not the
`x-cron-secret` header used above.

#### 10. See the week view

The slot list opens on the current week, which runs **Saturday to Friday**.
`Next ›` steps forward a week at a time. Each card's pill reports where *you
personally* stand on that slot: green means confirmed, amber with your
position means waiting, violet means open, and grey means full. Which one you
see on any given card depends on your own booking on that slot — as whoever
you're currently signed in as, you won't see all four at once here, only the
ones that match your own bookings.

The two pills with something left to do — violet **Book** and rose **Full —
join waiting list** — are buttons: they act in place, without leaving the
list. The other pills are status only. A failure keeps you on the list too,
with the reason in a red toast and the pill back the way it was.

##### The booking window

A member sees **two weeks and no more**: the one in progress and the one
after it. On the current week `‹ Prev` is dead; at the end of next week
`Next ›` is. A hand-typed `?week=` outside that pair snaps back to the
nearest week inside it, and the API filters the same way, so nothing further
out is merely hidden by the page. An admin, who has to build the calendar,
steps through all of it.

A week opens for booking **24 hours before it starts** — at midnight on the
Friday that ends the week before — and each slot closes 24 hours before its
own start. So on a Friday you can book anything from tomorrow (Saturday)
through next Friday; on a Tuesday, only what is left of the week you are in.
Both ends of that window have their own pill, neither of them a button:

- **Opens Fri 11 Sept** — the week has not opened yet. Every card in that
  week says the same date, because a week goes up for booking all at once.
  Sign in as any member and press `Next ›` to see it: the seeded 7-day slot
  wears this pill until the Friday.
- **Booking closed** — the slot starts in under 24 hours. Withdrawals close
  at the same moment, so the slot's own page swaps its **Withdraw** button
  for a line saying so.

The server holds the same line, and says which day: booking a slot before its
week opens answers `409 bookings for that week open on Fri 11 Sept`. That is
the quickest red toast to provoke, though you have to go through the API to
do it — the page will not offer you the button.

##### Booked, then confirmed

Courts are grouped by rank as soon as **four** people have booked — one
court's worth, the slot's own *Min per court* — and re-grouped on every
booking, withdrawal and admin move after that. Your card names your court and
the people on it from that moment: *Court 2 · Fay, Gus, Hana*. It never says
how many have booked in total; that is the admin's number, on the admin
pages.

Until bookings close the arrangement is provisional, and the blue **Booked**
pill says so. At the cutoff it settles: the pill turns green and reads
**Confirmed**, and that is when the club is emailed — one `SLOT_ALLOCATED`
each, naming courts and court-mates. Nothing is emailed about the reshuffles
before then, deliberately: a busy slot would otherwise send a dozen emails
about courts that had not been decided.

#### 11. See the club's history

Still signed in as `admin@example.com` from step 9 — no new sign-in needed.
Open **Admin** then **Club history** on the admin bar. The default range is the last 30 days,
which covers both past slots — eight rows. Narrow **From** to ten days ago
and the cancelled slot's two rows drop out; pick a player to see just their
record.

#### 12. See your history

Click **History**. Sign in as `dev@example.com` for the most interesting
record: Dev withdrew from the slot six days ago and re-booked it, so it
appears twice, and Dev's row on the cancelled slot reads "Withdrew" rather
than "Slot cancelled" — the outcome precedence rule.

This page is yours alone — every slot you booked, whether you played,
waited, withdrew, or the session was called off, and nobody else's rows,
whoever asks. It arrives 25 at a time: under the table sits the count and,
once there is a second page, the arrows to step through them. Changing
either date starts the list again at page one. The seeded demo gives Dev
three rows, so the arrows stay hidden until a player has more than 25 —
`&page=2` on `/api/me/history` is the quicker way to see the other end of
it.

#### 13. Manage the members

Sign back in as `admin@example.com` and open **Admin** → **Members**. Every
member is here from the start, whatever their status, 25 to a page.

**Finding one.** The search box matches name *or* email as you type; the two
selects narrow by category and by status. They combine, and the count under
the table always says what you are looking at — with nine seeded members the
arrows stay hidden, since one page holds them all. Searching is instant
because the whole roster is already loaded: a club is tens of people, not
thousands, so there is no round trip per keystroke.

**Editing one.** **Edit** on any row opens the popup, on top of the list
rather than in place of it — the list is still there when you close it, with
your search intact. The fields are the member's own: name, phone, rank,
category and whether they are a club admin. Email is shown but locked: the
address is a claimed row in the email index, and moving it is not an edit.
The buttons follow the member's status — **Approve**/**Reject** for someone
pending, **Save changes**/**Deactivate** for a member, **Reactivate** for
anyone rejected or deactivated. Escape, the ✕, or a click outside all close
it.

**Adding one.** **Add member** at the top right opens the same popup empty.
Name, email, rank and category are required; the member is created *and*
approved in one go, so they can book straight away, and they get one email —
the approval — rather than the pair a self-registration sends. The address
goes through exactly the same claim the sign-up form uses, so adding one that
already exists is refused rather than duplicated.

**Deleting one.** **Delete** asks first, then removes the member and gives
their email address back for re-registration. Try it on somebody who has
played and it is refused: *"this player has bookings on 6 slots and deleting
them would erase their name from the club history — deactivate them
instead"*. That is the same rule that stops you deleting a venue with slots
to come or a category with members in it — deletion is for the duplicate
account and the mistyped address; deactivation is for people with a record.
The one member you cannot delete at all is yourself.

**Their record.** **Playing history** in the popup is the same club history
the admin bar shows, narrowed to this one member: a date range, then the
totals — booked in total, played, not promoted, withdrew, removed, cancelled
— and every row under them. Open it on **Dev** for the fullest one, and drag
**From** forward to watch the totals and the rows move together.

#### 14. Venues and categories

**Admin** → **Venues & categories** is where the two lists behind everything
else live: the venue a slot is created at, and the category a member is
approved into. Both work the same way — **Add**, or **Edit** on a row, in the
same popup — and both refuse a deletion that would strand something: a venue
with slots still to come, a category with members in it (the **Members**
column is that number, so the refusal is never a surprise). The seed leaves
**Beginner** empty on purpose, so it is the one you can delete.

#### 15. Billing

Every player has an account: the sessions they *Played*, at the hourly rate
in force on the day, plus any items, less what they have paid. Nothing is
stored for a session — the charge is worked out from the slot each time, so
it always agrees with the history.

1. **Members** now shows **Hours** and **Due**. After a fresh seed Bo, Cleo
   and Dev each owe **£10.00**: two hours at £5 for the slot six days ago.
2. **Edit** Bo → **Account**: the statement, with **Add item** and **Record
   payment**. Add a *Club t-shirt* for £15, record a £20 cash payment, and
   watch Due follow — £25.00, then £5.00. Items and payments have **Edit**
   and **Delete**; sessions do not, because they come from the history.
3. **Rates & fees** lists the rate periods. Periods cannot overlap, and one
   with no end has to be given one before a later period can start. Change
   the rate and every session in its dates is re-priced, paid for or not.
4. The same screen adds an item to several members at once — a competition
   fee, say. Each gets their own line, editable on its own.
5. On a slot's **Roster**, **Free session** charges everyone who played it
   £0 — even after it has ended. Their hours still count.
6. Sign in as Bo and open **Account** in the nav: the same statement, with
   the balance in words. A member deactivated while signed in still reaches
   it, from the link on their status page, until that sign-in expires (30
   days after it was made). A deactivated member cannot ask for a new
   sign-in link, so after that an admin has to tell them what they owe.

Hours show as **—** until a rate exists; Due never waits, since items and
payments make it up whatever the rates.

### Troubleshooting

- **`npm run migrate` cannot connect** — MySQL is not up yet. Wait for
  `docker ps` to show `badminton-mysql` as `(healthy)`. If something else
  already holds port 3306 (another MySQL, say), stop it or change the port
  mapping in `docker-compose.yml` and `MYSQL_PORT` in `api/.env` to match.
- **http://localhost:4280 says "Cannot GET /"** — `api/public` is missing. Run
  `npm run build` in `web/` (the API logs a warning about this at start-up).
- **"Cannot reach the API" fills the page** — the server has stopped.
  Restart `npm run dev` and click **Retry**; the session lives in a cookie,
  so you stay signed in.
- **A sign-in link never arrives** — you have probably used that address's
  five links for the current clock hour; the sixth request is dropped in
  silence by design. Use another seeded account or wait for the next hour.
  Re-seeding does not reset the counter; `docker compose down -v` does.
- **`api/.local/mail/` is empty** — check `EMAIL_TRANSPORT=console` is in
  `api/.env`, and remember that everything except the magic link waits for
  the cutoff tick.
- **Signed in, but every request still says "sign in to continue"** — check
  `LOCAL_DEV=1` is set. Without it the session cookie is marked `Secure`,
  which a browser will not send back over plain `http://localhost`.

## Tests

```
cd api
npm test                    # unit tests: domain rules, email templates, route helpers (no database)
npm run test:integration    # the HTTP API end to end against MySQL
```

The integration suite starts the real server on a random port and drives it
over HTTP: registration races, magic-link sign-in and rate limiting, rank
allocation, simultaneous bookings never overselling a slot, waiting-list
promotion, roster controls, admin CRUD and its refusals, billing, and the
cutoff tick. It runs against a **separate `badminton_test` database** and
empties its tables first; it refuses to run against a database whose name
does not end in `_test`. `docker-compose.yml` creates that database on a
fresh volume; on an existing volume, or your own server, create it once:

```
docker exec -i badminton-mysql mysql -uroot -plocal-root-password < api/db/init/01-test-database.sql
```

CI (`.github/workflows/ci.yml`) runs the type-check and both suites on every
push and pull request, with MySQL as a service container. It also rebuilds
the React app and fails if the committed `api/public` does not match.

## Deploying

**Deploy the `api` folder — it is the whole site.** It holds the API, the
built React app (`api/public`) and the entry file, and needs no build step:

| Setting | Value |
|---|---|
| Application root | `api` (the folder itself, if you upload only its contents) |
| Startup / entry file | `server.js` |
| Start command, if asked | `npm start` (runs `node server.js`) |
| Install command | `npm install` (or `npm ci --omit=dev`) |
| Build command | none |
| Node.js version | 20.6 or newer |

`server.js` reads settings from `api/.env` if the file is there, and from
the host's environment variables otherwise; when both set something, the
environment variable wins. So either upload an `api/.env` (start from
`api/.env.example` and the table under *Environment variables*) or enter the same settings in your
host's control panel. Do not deploy `web/` — it is only the source of
`api/public`.

1. Create a MySQL 8 database (most managed MySQL services work; MariaDB 10.6+
   should too, but is not tested).
2. Start the app. **It creates any missing tables itself every time it
   starts** (the log says `database schema checked: N tables`), so neither the
   first deploy nor an update that adds tables needs a manual database step.
   If the database user is not allowed to create tables, run
   `npm run migrate` or import `api/db/schema.sql` with phpMyAdmin instead —
   both are safe to repeat.
3. Sign in as an admin and check **Admin → Settings** (when booking opens and
   closes) and **Admin → Rates & fees** (an hourly rate, or nothing is charged).

Or as a container, from the repository root:

```
docker build -t badminton .
docker run --env-file api/.env -p 8080:8080 badminton
docker run --rm --env-file api/.env badminton npm run migrate
```
4. Schedule the cutoff tick hourly: either set `TICK_INTERVAL_MINUTES=60` on
   the server, or enable the `schedule:` block in `.github/workflows/cutoff.yml`
   with the `PUBLIC_BASE_URL` and `CRON_SECRET` repository secrets set. Running
   both is harmless; a tick is idempotent.

### Club settings (Admin → Settings)

Kept in the database and changed in the app, not in environment variables:

| Setting | Default | Meaning |
|---|---|---|
| Booking opens every … at … | Friday, 00:00 | The weekly release moment, UK time |
| For slots in the next … days | 8 | Every slot starting within this many days of the release opens at it (7–60) |
| Booking closes … hours before the start | 24 | Booking and withdrawing stop; courts are confirmed and unneeded ones released |

The defaults reproduce the original fixed rules exactly. A slot that closes
short of numbers shows **Play anyway** and **Cancel session** on its roster;
if neither is chosen it is recorded as cancelled when it ends.

### Environment variables

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | `mysql://user:pass@host:3306/dbname`. Alternatively use the `MYSQL_*` variables below |
| `MYSQL_HOST` / `MYSQL_PORT` / `MYSQL_DATABASE` / `MYSQL_USER` / `MYSQL_PASSWORD` | MySQL connection, when `DATABASE_URL` is not set |
| `MYSQL_SSL` | `true` to require TLS to the database (typical for managed MySQL) |
| `MYSQL_POOL_SIZE` | Connection pool size (default 10) |
| `PORT` | HTTP port (default 4280) |
| `TRUST_PROXY` | `1` when behind a reverse proxy / load balancer |
| `JWT_SECRET` | Random string, at least 32 characters, signs session cookies |
| `PUBLIC_BASE_URL` | The site's public base URL (used in magic-link emails) |
| `CRON_SECRET` | Shared secret sent as `x-cron-secret` to `POST /api/cron/tick` |
| `TICK_INTERVAL_MINUTES` | Optional: run the cutoff tick inside the server every N minutes |
| `ADMIN_EMAILS` | Comma-separated addresses that become admins when they *register* |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | Send mail over SMTP (takes priority over Brevo) |
| `BREVO_API_KEY` / `BREVO_SENDER` | Send mail through Brevo when SMTP is not configured |
| `EMAIL_TRANSPORT` | `console` for local demos only: write mail to `api/.local/mail/` instead of sending |
| `LOCAL_DEV` | `1` only for plain-HTTP local runs (drops the cookie's `Secure` flag) |
| `WEB_DIR` | Override where the built web app is served from (default `api/public`) |
| `DEV_AUTH_KEY` | Demo only — **never in production**. Enables `GET /api/auth/dev-login?email=…&key=…`, a standing sign-in link |

## Accounts from the command line

`npm run manage-account -- --email x@example.com --name "X" --role admin`
creates or updates a member directly in the database; see
`.claude/skills/manage-account/SKILL.md` for every option.

## Membership form

`/membership` is the club's membership form (from
`docs/MembershipFormFinal-Ver-1.docx`), open to anyone, signed in or not.

1. The applicant fills it in and answers a small sum (the captcha).
2. The API checks it, stores it as UNVERIFIED and emails a link to the
   address given. Nothing reaches the admins yet.
3. Opening the link and pressing **Confirm my email** adds them to `players`
   as **Deactivated** (no rank, cannot sign in or book) and stores every form
   field in its own column in `member_details`. They are emailed a "thank you
   for registering, we will get back to you" message, with no sign-in link,
   and admins get a "new membership form" email.
4. To accept a member, an admin opens them in **Admin → Players** (the
   **Membership form** tab shows everything they filled in, including health
   answers) and chooses **Reactivate** with a rank and category. Only then
   can they sign in and book.

Addresses in `ADMIN_EMAILS` are let straight in as approved admins instead.
Unconfirmed forms are deleted by the cutoff tick once their 24-hour link
expires.

**Changing the thank-you email.** Its wording is in
`api/templates/membership-thanks.txt`: a `Subject:` line, a blank line, then
the body, with `{firstName}`, `{lastName}`, `{fullName}` and `{email}`
filled in. The file is read for every email, so an edit applies at once
with no restart. A redeploy from Git puts back the repository's copy, so
either change it in the repository, or keep your own copy outside the app
folder and point `MEMBERSHIP_THANKS_TEMPLATE` at it. If the file is missing
or has no `Subject:` line, built-in wording is used and the server log says so.

**Using it on the club's public website (no iframe).** The website shows its
own form and posts it straight to this API. Set `MEMBERSHIP_ALLOWED_ORIGINS`
on the booking server to the website's origins (live:
`https://www.titansmanchester.co.uk` and `https://titansmanchester.co.uk`;
test: `https://test.titansmanchester.co.uk`). Then either use
`public-site/membership-form.html` as it is or restyle it (its `API_BASE` is
already `https://book.titansmanchester.co.uk`), or build the form into the
site yourself against this API:

| Call | Request | Answer |
|---|---|---|
| `GET /api/membership/form` | none | `{ captcha: { question: "3 + 1", token }, privacyPolicyUrl }` |
| `POST /api/membership/apply` | JSON, `Content-Type: application/json`: `{ applicant: { firstName, lastName, mobile, homePhone, email, dateOfBirth: "YYYY-MM-DD", address, postcode }, emergency: { firstName, lastName, mobile, homePhone, email }, health: { activityRestrictions: "yes"/"no", activityRestrictionsDetails, medicalConditions, medicalConditionsDetails, medication, allergies, allergiesDetails }, consents: { rules: true, privacy: true, truthful: true }, signature, captchaToken, captchaAnswer, website: "" }` | `202 { sent: true }`, or `{ error }` with 400 (shown to the applicant, then fetch a new captcha), 403, 415 or 429 |

Send with `credentials: 'omit'` and always include `website` as an empty
hidden field. The emailed confirmation link opens this app's
`/membership/verify` page, so the applicant never needs to sign in to
the website.

An iframe is still possible (`/membership?embed=1`) but is off unless
`MEMBERSHIP_FRAME_ORIGINS` lists the sites allowed to frame it.

**Security.** Only the listed origins may call `/api/membership/*` from a
browser, and never with cookies. Because a plain HTML form post skips the
browser's CORS check, the server also refuses any POST whose `Origin` is not
this app or a listed site (403), and anything not sent as JSON (415). Every
page refuses to be framed unless `MEMBERSHIP_FRAME_ORIGINS` says otherwise.
Submissions are limited to 10 an hour per IP address and 3 verification
emails an hour per email address. The captcha is HMAC-signed, expires in 10
minutes and works once. A hidden honeypot field catches form-filling bots.
The response never reveals whether an address is already a member.
Verification tokens are stored only as hashes and work once.
Optional: `MEMBERSHIP_PRIVACY_URL` links the privacy policy from the form.
