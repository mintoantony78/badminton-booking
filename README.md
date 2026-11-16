# Badminton Court Booking

Design: `docs/superpowers/specs/2026-09-04-badminton-booking-design.md`

A booking system for a single badminton club: approved players book time
slots, the API groups confirmed players across courts by rank as soon as
there are enough of them to fill one court, and everyone gets emailed their
court when bookings close. See the design doc above for the full domain model
and decisions.

## Repository layout

```
/api    Azure Functions (Node 20) — the whole HTTP API. Complete.
/web    The SPA: plain HTML, CSS and ES modules, no framework and no build
        step beyond copying the folder to web/dist.
  staticwebapp.config.json   Azure Static Web Apps routing/headers config.
        It lives inside web/ because that is the deployed artifact folder
        (deploy.yml uploads app_location: 'web', output_location: 'dist')
        and SWA reads the file from there, not from the repository root.
        The SPA uses pushState routing, so without its navigationFallback
        every deep link and every refresh returns SWA's stock 404.
.github/workflows/
  deploy.yml   CI (test) on every push/PR, deploy only on manual dispatch.
  cutoff.yml   Hourly poke of the cutoff endpoint — currently disabled.
```

## Status: not deployed yet

This repo is **not currently deployed to Azure**. Automatic deployment on
push to `main` is intentionally disabled — see `.github/workflows/deploy.yml`
for the reasoning and how to turn it back on once the setup below is done.
Until then:

- Pushing to `main` (or opening a PR against it) runs the `test` job only
  (`tsc --noEmit` + `npm test` in `api/`). It does **not** deploy anything.
- Deploying requires manually running the `Deploy` workflow
  (Actions tab → "Deploy" → "Run workflow", or `gh workflow run deploy.yml`).
- The hourly cutoff tick (`cutoff.yml`) has its `schedule:` trigger commented
  out, so it will not run automatically until re-enabled (see that file).

## Run the demo locally

This has been exercised end to end on Windows with Node v24.16.0. Node 20 is
what CI and the eventual deployment target, but nothing below depends on
that — it's called out only because Node 24 is *why* several of the steps
below need a workaround. If you're on Node 20 you may not hit them.

### Prerequisites

- Docker (for the Cosmos DB emulator)
- Node 20+ (see the Node 24 note above)
- Azure Functions Core Tools v4 — `npm i -g azure-functions-core-tools@4`
- Azure Static Web Apps CLI — no global install needed, `npx` is used below

**About Azure Functions Core Tools on Node 24**: the npm package downloads a
prebuilt CLI zip on first run and extracts it. On this machine that
extraction fails, and the package's own error handler then crashes instead
of reporting it, so what you actually see is:

```
TypeError: chalk.red is not a function
```

(or, depending on exactly how the download/extract fails, a raw `ENOENT`
trying to spawn `.../azure-functions-core-tools/bin/func`). Either way, this
means **the CLI failed to extract**, not that the package is missing or that
your install is broken in some deeper way. The fix is to extract it by hand:

1. Find the zip URL the tool tried to download (it prints
   `attempting to GET "https://cdn.functions.azure.com/.../Azure.Functions.Cli.win-x64....zip"`
   before crashing) and download it yourself.
2. Extract it to a permanent location, e.g.
   `C:\Users\<you>\AppData\Local\func-cli`.
3. Add that folder to your `PATH`.
4. `npm uninstall -g azure-functions-core-tools`. This step matters: npm's
   own global bin folder is earlier on `PATH` than wherever you just added,
   so leaving the broken package installed means the shim there still
   shadows the real binary and `func` keeps failing exactly as before. Once
   it's uninstalled, `func` on `PATH` resolves to the binary you extracted.
5. Open a **new** terminal (`PATH` changes don't apply to already-open ones)
   and confirm with `func --version`.

### Set up once

```
docker compose up -d cosmos
# wait for the emulator's healthcheck — `docker ps` should show
# badminton-cosmos as (healthy) before the next step; it takes a few seconds

cp api/local.settings.json.example api/local.settings.json
cp api/.env.example api/.env
```

Both copies are needed and serve different things: `local.settings.json` is
read by `func start` (the Functions host); `.env` is read by `provision` and
`seed` below, which run as plain Node scripts via `--env-file` rather than
through the host. Copying only one leaves the other half of the setup
unconfigured.

Both files you just created are gitignored, and `api/.funcignore` also keeps
`.env` and `.local/` out of the deployment package. **Do not remove those two
entries as leftovers.** `func azure functionapp publish` packages the working
directory rather than the git index, so without them a publish run from a
developer's own machine would upload the JWT secret, the cron secret, the
Cosmos key and every unredeemed magic-link token in `api/.local/mail/` into a
deployed function app. (`local.settings.json` is deliberately not listed —
Core Tools already omits it.) You can check what a publish would contain
without publishing anything: `func pack --output ../pack.zip` and inspect the
zip.

```
cd api
npm ci
npm run provision
npm run seed
```

`provision` creates the Cosmos containers (idempotent — safe to re-run).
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

The two demo slots are **tomorrow** rather than a week out because a week does
not open for booking until the Friday before it starts (see *The booking
window* below): the days left in the current week are the only ones bookable
on every weekday, and tomorrow is the one that always exists. Seed before 6pm,
or tomorrow's 6pm slot is already inside its own 24-hour cutoff.

Both numbers are load-bearing for the walkthrough below, and neither is
reachable from the admin **Create slot** form — it has no *Min per court*
field, so *Max per court* cannot go below the server's default minimum of 4,
and `courtCount × maxPerCourt` is the only lever. That is why the walkthrough
books the seeded slots rather than one you create.

`seed` upserts whole documents, so re-running it **on the same day** resets
all seeded slots to the capacities above and clears every booking on them —
handy for starting the walkthrough over. It also rewrites all nine player
documents, so any **rank, status or admin change you made through the Admin
page's Members screen is reverted**; that is the seed doing its job, not the UI
silently failing. Re-running it on a **different day** adds more slots
rather than updating the existing ones, because slot ids are derived from the
current date (see Troubleshooting).

**A re-seed does not empty the outbox, and that breaks the walkthrough's
email arithmetic.** `seed` writes to `categories`, `venues`, `players`,
`emailIndex` and `slots` and touches neither `outbox` nor `authTokens`. So if
you book, re-seed, and *then* run the cron tick, the tick delivers the mail
queued for bookings that no longer exist: you get more files than the step
says, addressed to players whose bookings the re-seed just deleted, and every
count the walkthrough quotes (16, 11, 2, 4, 5) stops matching. If you are
going to re-seed mid-walkthrough, run the tick **first** so the outbox is
drained, or use the full reset at the end of Troubleshooting, which discards
the emulator's data entirely.

The seed also sets one hourly rate — £5 an hour from 1 January 2026, with
no end — so the demo shows real dues. Re-seeding rewrites it, which undoes
any rate changed on **Rates & fees**, just as it undoes changes to members.
After pulling this change into an existing demo, run `npm run provision`
once more: it adds the two new containers and leaves the rest alone.

### Run it

Two processes, in two terminals. The Static Web Apps CLI normally spawns
Core Tools itself, but its bundled copy refuses to run under Node 24, so
instead we start the Functions host ourselves and point the SWA CLI at it:

```
# terminal 1
cd api
npm run build
func start --port 7071

# terminal 2, from the repo root
npx @azure/static-web-apps-cli start web --api-devserver-url http://localhost:7071
```

`npm run build` before `func start` is not optional: the host loads compiled
JS from `api/dist/`, and an unbuilt `api/` starts cleanly but registers
**zero functions** — every request 404s in a way that looks like a routing
bug rather than a missing build.

Once both are up, open **http://localhost:4280**.

### Signing in and reading mail

There's no real email in this demo. `EMAIL_TRANSPORT=console` (set in
`api/.env` and `local.settings.json`) makes the API print every message to
the Functions terminal and also write it as a `.txt` file under
`api/.local/mail/`. To sign in, request a magic link for one of the seeded
addresses below, then open the newest file in `api/.local/mail/` (or read
the Functions terminal) and follow the link inside it.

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

All admin endpoints are under `/api/manage/...` — the Functions host
reserves the `admin` route prefix for itself, so `/api/admin/...` 404s. You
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
every other action but not this one, so it is exercised only by
`api/tests/integration`. If you want to try it yourself from a terminal,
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

- **`func: command not found`, or `chalk.red is not a function`** — see the
  Core Tools note under Prerequisites above; the second one means the CLI
  zip failed to extract, not that anything is missing.
- **Port 4280 or 7071 already in use** — a previous `func start` or SWA CLI
  process is probably still running from an earlier session; find and stop
  it (`netstat -ano | findstr :7071`, then stop that PID) before starting a
  fresh one.
- **Port 8081 already in use** — something else already has the Cosmos
  emulator's port; `docker compose up -d cosmos` will still report success,
  but the container never becomes healthy and `provision` then fails with
  an opaque connection error that doesn't mention a port at all. Check with
  `netstat -ano | findstr :8081` and stop whatever's holding it (an emulator
  from an unrelated project is the usual cause) before retrying.
- **"Cannot reach the API" fills the page** — that card is what the SPA shows
  when a request fails with anything other than a 401, and on this machine it
  almost always means the Functions host has died (see the next entry).
  Restart `func start --port 7071` and click **Retry** on the card; you do not
  need to sign in again, because the session lives in a cookie. A 401 is
  handled separately and still takes you to the sign-in page, so an outage is
  never reported to you as being signed out.
- **A sign-in link never arrives, and no new file appears in
  `api/.local/mail/`** — you have probably used up that address's five links
  for the current clock hour (see "Signing in and reading mail" above). The
  bucket is keyed to the wall-clock hour, so it clears at the top of the next
  one; until then, use a different seeded account. Re-seeding does *not* help
  — the counters live in the `authTokens` container, which `seed` never
  touches — but the full reset at the bottom of this list does, since the
  emulator keeps no volume.
- **The Functions host dies on its own after roughly a minute or two** —
  this happens on this machine because `AzureWebJobsStorage` is intentionally
  left unset for the demo, combined with running Core Tools on Node 24. It
  is not a sign the demo is broken. Just re-run `func start --port 7071`;
  nothing about your session or the seeded data is lost, since all of it
  lives in the Cosmos emulator, not in the Functions host's memory.
- **`provision` fails to connect** — the Cosmos emulator wasn't finished
  starting up yet. Wait for `docker ps` to show `badminton-cosmos` as
  `(healthy)`, then re-run.
- **`api/.local/mail/` is empty** — either `EMAIL_TRANSPORT` isn't set to
  `console` in `api/.env`/`local.settings.json`, or you're looking before
  running the cron tick (see "Signing in and reading mail" above — almost
  everything except the magic link needs it).
- **Signed in, but every request still says "sign in to continue"** — check
  `LOCAL_DEV=1` is set. Without it the session cookie is marked `Secure`,
  which a browser refuses to store or send back over plain `http://localhost`.
- **Re-seeding on a later day adds slots instead of replacing the old
  ones** — slot ids are derived from the current UTC date
  (`slot_<timestamp>_<venue>`), so running `npm run seed` again tomorrow
  creates two *more* slots rather than touching yesterday's. This is
  expected, not a bug in the seed script. To start over cleanly:
  ```
  docker compose down -v
  docker compose up -d cosmos
  # wait for healthy, then:
  cd api && npm run provision && npm run seed
  ```

## Setup that cannot be automated

The following has to be done by hand, once, outside of CI, before a real
deployment:

### 1. Azure resources

- Create an **Azure Static Web Apps** resource (Free tier), with the GitHub
  repo connected via the deployment token workflow (or connect it later —
  the workflow in this repo does not require the SWA resource to create the
  GitHub connection itself).
- Create a **Cosmos DB** account (Free tier, 1000 RU/s / 25 GB).
- Create a **Brevo** account (free tier, 300 emails/day) and a verified
  sender address.

### 2. Provision the Cosmos containers

The API expects nine containers — `players`, `emailIndex`, `categories`,
`venues`, `slots`, `authTokens`, `outbox`, `settings` (the hourly rates) and
`accountLines` (items and payments, partitioned by player). `CONTAINER_SPECS` in
`api/src/infra/cosmos.ts` is the authoritative list, including partition keys.
Note there is no `bookings` container: a booking is a domain object stored
inside its slot document, which is what makes a seat change a single
etag-guarded write. Run the
provisioning script once against the Cosmos account, with `COSMOS_ENDPOINT`
and `COSMOS_KEY` set in the environment:

```
cd api
COSMOS_ENDPOINT=https://your-account.documents.azure.com:443/ \
COSMOS_KEY=your-primary-key \
npx tsx scripts/provision.ts
```

This is idempotent (`createIfNotExists`), so it is safe to re-run. Run
`npm run provision` against the Azure Cosmos account before deploying a
version that adds containers — this billing release adds `settings` and
`accountLines`, and the Members screen's Hours and Due need them.

### 3. Application settings (Azure Functions / SWA API)

Set these as Application Settings on the Static Web Apps resource (or in
`api/local.settings.json`, gitignored, for local development):

| Variable | Purpose |
|---|---|
| `COSMOS_ENDPOINT` | Cosmos DB account URI |
| `COSMOS_KEY` | Cosmos DB primary key |
| `JWT_SECRET` | Random string, at least 32 characters, signs magic-link/session tokens |
| `SMTP_HOST` | SMTP server host. When set, mail sends over SMTP instead of Brevo — takes priority if both are configured |
| `SMTP_PORT` | SMTP server port (default `587`) |
| `SMTP_SECURE` | `true` for implicit TLS (typically port 465); omit or `false` for STARTTLS (typically port 587) |
| `SMTP_USER` / `SMTP_PASS` | SMTP auth credentials (e.g. an app password for a Gmail/Outlook/other mailbox) |
| `SMTP_FROM` | "From" address/header used for SMTP sends, e.g. `Court Booking <you@example.com>` — required whenever `SMTP_HOST` is set |
| `BREVO_API_KEY` | Brevo API key for sending mail (used only when `SMTP_HOST` is not set) |
| `BREVO_SENDER` | Verified "from" address for Brevo |
| `PUBLIC_BASE_URL` | The deployed site's base URL (used in magic-link emails and by the cron tick) |
| `CRON_SECRET` | Shared secret the cutoff workflow sends as `x-cron-secret` to authenticate the tick endpoint |
| `ADMIN_EMAILS` | Comma-separated emails bootstrapped as admins at *registration* (not on first login — before any admin exists in Cosmos). Set this before an intended admin registers: registering while an address is missing from this list creates a `PENDING` player instead, and re-registering the same address later is rejected as a duplicate |
| `DEV_AUTH_KEY` | Optional, for demos only — **never set this on a real production deployment**. When set, `GET /api/auth/dev-login?email=<address>&key=<this value>` signs that address straight in and redirects to `/`, skipping the magic-link email entirely: a standing, bookmarkable sign-in link. Left unset, the route always answers 404 (it does not "reject" a request — it behaves as if it does not exist at all, same as a wrong key). Anyone holding both the key and a registered member's email can sign in as them, so treat the key itself as a secret and rotate/remove it once real members are on the site |

### 4. GitHub Actions secrets

Set these as repository secrets (Settings → Secrets and variables → Actions)
before running the `Deploy` or `Cutoff tick` workflows manually:

| Secret | Used by |
|---|---|
| `AZURE_STATIC_WEB_APPS_API_TOKEN` | `deploy.yml` — deployment token from the SWA resource |
| `PUBLIC_BASE_URL` | `cutoff.yml` — same value as the app setting above |
| `CRON_SECRET` | `cutoff.yml` — same value as the app setting above |

`GITHUB_TOKEN` is provided automatically by Actions and needs no setup.

### 5. First deploy, then re-enable automation

1. Set the secrets above.
2. Manually run the `Deploy` workflow to publish the first version.
3. Once that succeeds, uncomment the `schedule:` trigger in
   `.github/workflows/cutoff.yml` so the hourly tick runs on its own.
4. Optionally, restore automatic deployment on push to `main` — see the
   comment at the top of `deploy.yml` for exactly what to change.

## Local development

For running the whole demo (Cosmos emulator, seeded data, both processes,
the web UI at http://localhost:4280), see **"Run the demo locally"** above —
it documents workarounds this section doesn't, for problems you will very
likely hit (Azure Functions Core Tools failing to install/run, in
particular). Don't run `npm start` below before reading that section, or
the first thing you'll see is a `chalk.red is not a function` crash with no
explanation.

For just the API, without the web frontend or the Cosmos emulator wired up:

```
cd api
npm ci
npm run build       # tsc
npm test            # vitest
npm start            # build + func start (requires Azure Functions Core Tools)
```

`api/local.settings.json` (gitignored) should hold the application settings
from the table above for local runs. Note that `npm start` here only starts
the Functions host — it never serves `web/`, so hitting it directly gets
you JSON API responses, not the app in a browser; for that, follow
"Run the demo locally" instead.
