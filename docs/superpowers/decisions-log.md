# Decisions taken during implementation

Every judgement call made without asking, across the backend build (16 tasks)
and the local demo (10 tasks). Recorded because these were decisions taken on
the club's behalf, and whoever inherits this should be able to see them and
undo any they disagree with.

Format: **what was decided** — why — what it costs if wrong.

---

## Design decisions that changed behaviour

**Court releases happen only at the cutoff.** The spec said so in bold; the code
released on *any* re-allocation. Four withdrawals from a slot five weeks out
permanently destroyed a court, emailed admins to cancel it, and dropped capacity
below the confirmed count — so every later booking was waitlisted and could
never be promoted. The system refused the exact bookings that would have
justified keeping the court. *Cost if wrong: a slot holds a court a few days
longer than needed, which is recoverable.*

**`playAnyway` is accepted only on an `UNDER_STRENGTH` slot.** Unscoped, it was
a second door to the same pre-cutoff collapse. The decision answers "too few
players — play anyway?" and is meaningless elsewhere.

**Pending, rejected and deactivated players get 403 from the slot routes.** Slot
detail exposes other members' names and ranks through court-mates. `/api/me`
deliberately still answers them, so they learn their own status rather than
hitting a blank screen.

**Admin API paths are `/api/manage/...`, not `/api/admin/...`.** The Azure
Functions host reserves the `admin` route prefix and refuses to register any
route beginning with it — all 14 admin routes were silently unregisterable, in
production as well as locally. The SPA's *browser* routes remain `/admin/...`;
that is a different namespace, served by the static host.

**Cancelled slots stay visible in "my bookings"**, pinned by a test. A booking
vanishing without explanation is worse than one shown as cancelled.

**Admins cannot demote or deactivate themselves.** The last admin locking
themselves out has no recovery path in the app.

**Waitlist position is worded as information, never a promise.** Promotion is by
best rank fit, so position 3 can be promoted ahead of position 1.

**`allocatedAt` means the most recent allocation, not the first.** `ALLOCATED`
is not terminal, so a withdrawal re-runs allocation and re-stamps it.

**An admin's demotion sticks.** A demoted player used to be put straight back
by the promotion pass whenever nobody else was waiting — the only candidate
for the seat they had just freed was themselves — so moving someone to the
waiting list appeared to do nothing, and after the cutoff every attempt queued
a "you have been promoted" email. A demoted entry is now `held`: promotion
skips it until an admin confirms the player again, and the freed seat goes to
whoever else is waiting or stays open. *Cost if wrong: a seat an admin emptied
stays empty until an admin fills it.*

**Session charges are derived on every read, never stored.** Balances cannot
drift from the history, and a rate change re-prices sessions with no
migration. The cost is a read of every finished slot since the billing start
(the earliest rate period's `from`) — the fan-out the club history's 366-day
cap exists to bound, bounded here by the billing start instead. Account lines
are read whole (one cross-partition query, unbounded — they only grow), and
every change in a member's Account tab re-runs the Members list's fan-out;
both are fine at a club's size. *Revisit if the Members list becomes
noticeably slow: have the tick record an hours line per player as each slot
completes, and keep pricing on read.*

**All rate periods live in one document** (`settings/rates`), so the overlap
check and the write share one `If-Match`. *Cost if wrong: a club with hundreds
of periods would outgrow it — not a club's shape.*

**Money is whole pence everywhere below the screens.** The screens accept and
show pounds; nothing else ever sees a fraction.

**`/account` is routed ahead of the status gate**, and `/me/account` uses
`requirePlayer`: a deactivated member may still owe money and must be able to
see it, while every other page keeps showing them only their status. This
only helps a session from before deactivation: `issueMagicLink` sends no
link to a deactivated member. Whether deactivated members may sign in is
still open — a security decision for the club.

---

## Deployment and safety

**Automatic deployment is disabled.** The `test` job runs on push and PRs; the
deploy job and the hourly cutoff cron are manual-trigger only. `deploy.yml`
documents exactly what to change to enable them. *Cost if wrong: two triggers to
flip when you do want to deploy.*

**`close_preview` was removed** rather than kept reachable. It tears down the
preview environment a PR-triggered deploy creates; with deploys manual-only, no
preview is ever created, and a manual dispatch has no PR context to act on.

**`api/.env` and `api/.local/` are excluded from the deployment package.**
Verified with `func pack`: before the fix the package contained `.env` and 67
live magic-link tokens. This shipped outside the normal fix budget because it
was a credential exposure path.

**The repo was created private.** Making it public later is trivial; un-
publishing an indexed repository is not.

**No data migration for the roster-corruption bug.** Nothing is deployed and no
database holds real data, so there is no corrupt state to repair.

---

## Deliberate non-fixes

**An admin-moved player is not emailed about their own court change.** Real
defect, confirmed at source: the court diff is computed after the move is
already written, so the moved player's before and after are identical and only
knock-on movers are notified. Deferred because it touches email semantics and
the same code a Critical fix had already rewritten — it needs its own tests and
review, not a hurried edit at the end of a UI plan. **This is the first item of
follow-up work.**

**`swap` has no UI control.** It needs two player selections and an interaction
unlike every other roster control; inventing that at the end of a plan is how a
demo grows a half-built feature. Documented as API-only.

**`api/.omc/state/` remains in the deployment package.** Three files, no
credentials — a local path and a session UUID. It exists only because this repo
was worked on with that tooling; a clean checkout has none, so CI's package
never contains it. Solving it in a project's deploy config is the wrong place.

**The shared test config does not load `.env`.** Several unit tests assert what
happens when `JWT_SECRET` and the Brevo keys are *absent*; supplying them
suite-wide would turn passing tests red in a way that mimics a code defect. The
integration run has its own config.

**The race test does not assert that a collision occurred.** Whether two
concurrent requests collide is timing-dependent, and a test that fails
intermittently on correct code trains people to re-run until green. A separate
test pins the `If-Match` mechanism deterministically.

---

## Environment and tooling

**Functions Core Tools was installed by manual extraction.** The npm wrapper is
broken on Node 24: it downloads the CLI, fails to extract it, and its own error
handler then crashes with `chalk.red is not a function`, hiding the real cause.
The binary lives at `C:\Users\ma112354\AppData\Local\func-cli`, prepended to the
user PATH ahead of the broken shim. One Japanese localisation resource for the
*PowerShell* worker failed to extract; this project is a Node worker and never
loads it.

**The demo runs as two processes**, not the documented single `swa start` — the
SWA CLI refuses to run its bundled Core Tools under Node 24.

**npm scripts avoid POSIX `VAR=value command` prefixes**, which are a syntax
error under `cmd.exe`, where these scripts actually run.

**`.env` lives in `api/`**, the working directory for both the tsx scripts and
the Functions host.

---

## Process decisions

**The demo walkthrough uses two seeded slots.** The 2-court slot at capacity 8
fills unaided and demonstrates rank grouping; the 1-court slot at capacity 5
demonstrates overflow, waitlist and promotion. An earlier attempt to run both
from one slot silently stopped demonstrating rank allocation at all.

**A `maxPerCourt` input was added to the create-slot form.** The API accepts the
parameter; a form that cannot express it is quietly misleading about what an
admin can do.

**Integration tests clean up after themselves.** They were leaving `slot_race_*`
documents in the demo's own slot list. A test that leaves debris is itself the
defect; pruning elsewhere would have hidden it.

**Two deliberate deviations from the one-fix-wave rule**, both recorded rather
than taken quietly: the credential fix above, and three README corrections
(a wrong sign-in count, and a missing warning that re-seeding leaves the outbox
full of mail for bookings that no longer exist).

---

## Slot cards and history

**Withdrawal and removal outrank slot cancellation** in a history row. Someone
who left before the slot was cancelled did not have a session cancelled on them,
and the record must not credit them with one.

**The admin history query requires a date range, capped at 366 days.** The slots
container is partitioned by `/id`, so every query over it fans out across every
slot the club has ever held. This is the one screen whose cost grows with the
club's whole history, so the bound is at the edge rather than left to grow.

**The card grid merges `/api/slots` with `/api/me/bookings`.** The first omits
cancelled slots and the second does not; merging keeps a cancelled slot visible
to whoever booked it, which an earlier decision requires. Building the grid from
the slot list alone would have dropped it silently.

**Week arithmetic runs on London calendar dates as plain strings.** Arithmetic
on instants moves slots into the wrong week at each DST transition.

**The chosen week lives in the URL; the filters do not.** A week is worth
linking to and worth returning to after opening a slot; a filter is a momentary
narrowing.

**`PLAYED` means "still confirmed once the slot was over".** It is not
attendance — nobody registers at the door — and no screen may imply otherwise.

---

## Known open items

1. The admin-move `COURT_CHANGED` defect above — the first thing to fix.
2. The race test could be made deterministic by racing the two *writes* rather
   than the two bookings, so the retry path is exercised on every run.
3. Six questions the build surfaced that the spec never answered — see §14a of
   the design document.
4. Magic links are rate-limited to 5 per address per hour, and the sixth is
   dropped silently because the endpoint always answers 200 to avoid
   enumerating members. The walkthrough sits exactly at that limit.
5. Minor UI polish: keyboard affordances on clickable rows, a Move button shown
   on rows where it cannot succeed, and hardcoded category/venue ids in the
   admin forms.
