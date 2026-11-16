# Early Court Allocation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Group courts by rank as soon as a slot has `minPerCourt` confirmed players, keep that arrangement provisional and silent until the cutoff, and show a player their own court instead of a head-count.

**Architecture:** One condition changes in `reconcile` (`api/src/domain/booking.ts`): allocate from `confirmed >= minPerCourt`, and only write `status`/`allocatedAt` when finalising at the cutoff. `effectsFor` gains a single guard so nothing is emailed before finalisation. The web layer derives `Booked` vs `Confirmed` from `cutoffAt` and renders a court row where the `n/m booked` line used to be.

**Tech Stack:** Azure Functions v4, TypeScript strict, Vitest, plain ES-module web UI (no bundler, no framework, no build step), Playwright for the browser pass.

**Spec:** `docs/superpowers/specs/2026-09-06-early-court-allocation-design.md`

## Global Constraints

- Allocation trigger is `confirmed >= minPerCourt` — the slot's own field. Never hard-code `4`.
- A pre-cutoff allocation writes courts only: `status` stays `OPEN` and `allocatedAt` stays `null`.
- Finalisation is `now >= cutoffAt || options.ignoreMinimum === true`, and only finalisation writes `status`, `allocatedAt` and court releases.
- `effectsFor` returns no emails unless the slot has finalised (`status` is `ALLOCATED` or `UNDER_STRENGTH`).
- `Booked` vs `Confirmed` is derived from `cutoffAt` in the client. No new `BookingStatus`, no stored field, no migration.
- Members see their own court only. Head-counts and the full roster stay admin-only.
- `allocate()` in `api/src/domain/allocation.ts` is not modified by any task in this plan.
- Run `npm test` and `npx tsc --noEmit` from `api/` before every commit; both must be clean.
- Commit messages end with:
  `Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>`
  `Claude-Session: https://claude.ai/code/session_015rQdkmAQzjGUQ5sZTXB5Z1`

---

## File Structure

| File | Responsibility | Task |
|---|---|---|
| `api/src/domain/booking.ts` | `reconcile`'s trigger, provisional vs final, court clearing, `willAllocate` | 1 |
| `api/tests/domain/reconcile.test.ts` | provisional/final reconcile behaviour | 1 |
| `api/tests/domain/roster-actions.test.ts` | advance-pin fixtures move below the threshold | 2 |
| `api/tests/domain/release-cutoff.test.ts` | releases still only at the cutoff | 2 |
| `api/src/services/slotService.ts` | the finalisation guard on `effectsFor` | 3 |
| `api/src/emails/templates.ts` | `BOOKING_ACK` wording | 3 |
| `api/src/routes/slots.ts` | structured `courtMates`, court on `/me/bookings` | 4 |
| `web/pages/slots.js` | `cardState` states, court row, detail page | 5 |
| `web/icons.js`, `web/style.css` | the `bookmark` icon and the per-state palette | 5 |
| `api/scripts/seed.ts`, `README.md` | a demo that shows courts, and the docs | 6 |

---

### Task 1: Allocate from `minPerCourt`, finalise at the cutoff

**Files:**
- Modify: `api/src/domain/booking.ts` — `reconcile` and `willAllocate`
- Test: `api/tests/domain/reconcile.test.ts`

**Interfaces:**
- Consumes: `capacityOf`, `isAfterCutoff` from `api/src/domain/rules.js`; `allocate` from `api/src/domain/allocation.js`.
- Produces: `reconcile(slot, rankOf, now, options)` unchanged in signature and in `ReconcileResult` shape. Its new behaviour — provisional courts on an `OPEN` slot — is what Tasks 3, 4 and 5 build on.

- [ ] **Step 1: Write the failing tests**

Add to `api/tests/domain/reconcile.test.ts`, in a new `describe` block after the existing `reconcile — allocation on fill` block. The fixtures `slot`, `booking`, `rankOf` and `TEN` already exist at the top of that file.

```ts
describe('reconcile — provisional allocation before the cutoff', () => {
  it('allocates as soon as one court could be filled, without finalising', () => {
    const s = slot(TEN.slice(0, 4).map((id, i) => booking(id, i)));
    const result = reconcile(s, rankOf, BEFORE_CUTOFF);

    expect(result.slot.status).toBe('OPEN');
    expect(result.slot.allocatedAt).toBeNull();
    expect(result.slot.bookings.filter((b) => b.court === 1)).toHaveLength(4);
    expect(result.released).toBe(0);
  });

  it('leaves a slot with too few players alone', () => {
    const s = slot(TEN.slice(0, 3).map((id, i) => booking(id, i)));
    const result = reconcile(s, rankOf, BEFORE_CUTOFF);

    expect(result.slot.status).toBe('OPEN');
    expect(result.slot.bookings.every((b) => b.court === null)).toBe(true);
  });

  it('clears allocated courts when the roster falls back below the minimum', () => {
    const s = slot([
      booking('asha', 0, { court: 1 }),
      booking('cy', 1, { court: 1 }),
      booking('eve', 2, { court: 1 }),
      booking('gus', 3, { court: 1, status: 'WITHDRAWN', withdrawnAt: '2026-09-02T10:00:00.000Z' }),
    ]);
    const result = reconcile(s, rankOf, BEFORE_CUTOFF);

    expect(result.slot.status).toBe('OPEN');
    expect(result.slot.bookings.every((b) => b.court === null)).toBe(true);
  });

  it('leaves an admin pin standing when it clears allocated courts', () => {
    const s = slot([
      booking('asha', 0, { court: 2, pinned: true }),
      booking('cy', 1, { court: 1 }),
      booking('eve', 2, { court: 1 }),
    ]);
    const result = reconcile(s, rankOf, BEFORE_CUTOFF);

    const asha = result.slot.bookings.find((b) => b.playerId === 'asha')!;
    expect(asha.court).toBe(2);
    expect(asha.pinned).toBe(true);
    expect(result.slot.bookings.find((b) => b.playerId === 'cy')!.court).toBeNull();
  });

  it('finalises at the cutoff, from a slot that was already grouped', () => {
    const s = slot(TEN.slice(0, 8).map((id, i) => booking(id, i, { court: i < 4 ? 1 : 2 })));
    const result = reconcile(s, rankOf, AFTER_CUTOFF);

    expect(result.slot.status).toBe('ALLOCATED');
    expect(result.slot.allocatedAt).toBe(AFTER_CUTOFF.toISOString());
  });
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd api && npx vitest run tests/domain/reconcile.test.ts`
Expected: FAIL — the first case reports `status: 'ALLOCATED'` and a non-null `allocatedAt`, because today's `reconcile` finalises whenever it allocates.

- [ ] **Step 3: Change the trigger and split provisional from final**

In `api/src/domain/booking.ts`, inside `reconcile`, replace the `// 2. Decide whether to allocate at all.` block:

```ts
  // 2. Decide whether to allocate at all. Courts are grouped as soon as there
  //    are enough players for one — the arrangement is provisional until the
  //    cutoff, and re-run on every roster change until then.
  const enoughForOneCourt = confirmedOf(working).length >= working.minPerCourt;
  const shouldAllocate =
    options.forceAllocate === true ||
    options.ignoreMinimum === true ||
    working.status === 'ALLOCATED' ||
    working.status === 'UNDER_STRENGTH' ||
    enoughForOneCourt ||
    isAfterCutoff(working, now);

  if (!shouldAllocate) {
    // Court numbers left by an earlier, larger roster describe an arrangement
    // that no longer holds. A pin is not an arrangement but an admin's
    // decision, and `applyRosterAction` deliberately accepts one before
    // allocation runs, so clearing it here would discard what that guard just
    // accepted.
    const cleared = working.bookings.map((b) =>
      b.court !== null && !b.pinned ? { ...b, court: null } : b,
    );
    return {
      slot: { ...working, bookings: cleared },
      promoted, courtChanges: [], released: 0, underStrength: false,
    };
  }
```

Then replace the block that writes the new slot at the end of `reconcile`:

```ts
  // Only the cutoff — or the admin's "play anyway", which is a cutoff decision
  // (see the note on releases above) — fixes a slot's arrangement. Before that
  // the courts are provisional: they are written to the bookings so everyone can
  // see them, but the slot stays OPEN with a null allocatedAt, so `dueForCutoff`
  // still finds it, `effectsFor` still says nothing, and ALLOCATED keeps its one
  // meaning: this slot's courts are final.
  const finalising = isAfterCutoff(working, now) || options.ignoreMinimum === true;
  const released = result.underStrength || !finalising ? 0 : result.released;

  working = {
    ...working,
    bookings,
    ...(finalising
      ? {
          status: result.underStrength ? ('UNDER_STRENGTH' as const) : ('ALLOCATED' as const),
          allocatedAt: result.underStrength ? working.allocatedAt : now.toISOString(),
        }
      : {}),
    courtCount: working.courtCount - released,
    courtsReleased: working.courtsReleased + released,
  };
```

Delete the now-unused `const full = ...` line and the `releasesArePermanent` line the `released` calculation above replaces, keeping the long comment that explains why releases are cutoff-only — move it above `const finalising`.

- [ ] **Step 4: Update `willAllocate` to match**

In the same file, `willAllocate` mirrors `shouldAllocate` and must move with it. Replace its body:

```ts
  return (
    slot.status === 'ALLOCATED' ||
    slot.status === 'UNDER_STRENGTH' ||
    confirmedOf(slot).length + extraConfirmed >= slot.minPerCourt ||
    isAfterCutoff(slot, now)
  );
```

Update its doc comment: the capacity test it used to make is now a `minPerCourt` test, and the "OPEN, not-full, pre-cutoff slot" it describes is now "a slot with fewer than `minPerCourt` confirmed". `capacityOf` may become unused in this file — if `tsc` says so, drop it from the import.

- [ ] **Step 5: Run the whole domain suite**

Run: `cd api && npx vitest run tests/domain/`
Expected: the new tests PASS. Two existing tests in `reconcile.test.ts` now fail on their old premises and must be corrected, not worked around:
- `allocates and sets ALLOCATED when the slot reaches capacity` → a full pre-cutoff slot is now grouped but not finalised. Rename to `groups a full slot without finalising it before the cutoff`, assert `status: 'OPEN'`, `allocatedAt: null`, and keep the court-1 membership assertion, which is unchanged.
- `leaves an unfilled slot OPEN and unallocated before the cutoff` → 8 confirmed is now grouped. Change the fixture to `TEN.slice(0, 3)` and keep both assertions.

Any other failure in `tests/domain/` belongs to Task 2 — note it and continue.

- [ ] **Step 6: Commit**

```bash
git add api/src/domain/booking.ts api/tests/domain/reconcile.test.ts
git commit -m "feat: group courts as soon as one can be filled"
```

---

### Task 2: Bring the surrounding domain tests onto the new rule

**Files:**
- Modify: `api/tests/domain/roster-actions.test.ts:68-118`
- Modify: `api/tests/domain/release-cutoff.test.ts`
- Modify: `api/tests/domain/withdraw-rebook.test.ts` (only if it fails)

**Interfaces:**
- Consumes: `reconcile` and `applyRosterAction` with Task 1's behaviour.
- Produces: nothing new — this task ends with `tests/domain/` fully green.

- [ ] **Step 1: See exactly what Task 1 broke**

Run: `cd api && npx vitest run tests/domain/`
Expected: failures concentrated in `roster-actions.test.ts`'s `move only rejects a court pin when allocation will actually run` block, whose 8-confirmed fixture now *does* allocate.

- [ ] **Step 2: Move the advance-pin fixture below the threshold**

In `api/tests/domain/roster-actions.test.ts`, that block's premise — "8 confirmed is neither full nor past cutoff, so reconcile will not allocate" — is no longer true. Replace `const EIGHT = ...` and the two tests that use it as the not-allocating case:

```ts
  // Allocation now runs from the fourth booking, so the window where an
  // advance pin cannot yet be acted on is a slot below minPerCourt: three
  // confirmed on a 3x5 slot with minPerCourt 4. The pin must still be stored,
  // and still honoured once the slot fills.
  const THREE = Array.from({ length: 3 }, (_, i) => booking(`r${i}`));

  it('accepts and stores an advance pin on a slot too small to allocate yet', () => {
    const three = openThreeCourts(THREE);
    const result = applyRosterAction(three, { kind: 'move', playerId: 'r0', court: 3 }, NOW);
    expect('slot' in result).toBe(true);
    if ('slot' in result) {
      const moved = result.slot.bookings.find((b) => b.playerId === 'r0')!;
      expect(moved.court).toBe(3);
      expect(moved.pinned).toBe(true);
    }
  });

  it('keeps that advance pin through a reconcile that allocates nothing', () => {
    const pinned = applyRosterAction(openThreeCourts(THREE), { kind: 'move', playerId: 'r0', court: 3 }, NOW);
    if ('error' in pinned) throw new Error(pinned.error);

    const result = reconcile(pinned.slot, () => 50, NOW);
    const moved = result.slot.bookings.find((b) => b.playerId === 'r0')!;
    expect(moved.court).toBe(3);
    expect(moved.pinned).toBe(true);
  });

  it('honours that advance pin once the slot fills and allocation actually runs', () => {
    const pinned = applyRosterAction(openThreeCourts(THREE), { kind: 'move', playerId: 'r0', court: 3 }, NOW);
    if ('error' in pinned) throw new Error(pinned.error);

    // Fill to 15 confirmed: startingCourts is then floor(15 / 4) = 3, so
    // court 3 opens and the pin stored above must be honoured.
    const filled = openThreeCourts([
      ...pinned.slot.bookings,
      ...Array.from({ length: 12 }, (_, i) => booking(`s${i}`)),
    ]);
    const result = reconcile(filled, () => 50, NOW);
    expect(result.slot.bookings.find((b) => b.playerId === 'r0')!.court).toBe(3);
  });
```

The third test in that block — `still refuses a move where allocation does run and the named court will not open` — keeps its `EIGHT`-with-`status: 'ALLOCATED'` fixture and its expectation. Declare `const EIGHT = Array.from({ length: 8 }, (_, i) => booking(`r${i}`));` alongside `THREE` so it still has its roster. Note that its `reconcile` assertion of `status: 'ALLOCATED'` in the "honours that advance pin" test must be dropped: a pre-cutoff slot no longer finalises, and the court assertion is the point of the test.

- [ ] **Step 3: Fix any remaining domain failures against the spec, not against convenience**

`release-cutoff.test.ts` asserts the property this plan must not break — no release before the cutoff — so its expectations stand; only fixtures whose comments claim "will not allocate" need their wording corrected. If a test in `withdraw-rebook.test.ts` fails because a slot is now grouped where it previously was not, update the expected court values; never relax an assertion about which entry was written.

- [ ] **Step 4: Run the full suite**

Run: `cd api && npx vitest run && npx tsc --noEmit`
Expected: all green.

- [ ] **Step 5: Commit**

```bash
git add api/tests/domain
git commit -m "test: move the domain suite onto early allocation"
```

---

### Task 3: Say nothing until the courts are final

**Files:**
- Modify: `api/src/services/slotService.ts` — `effectsFor`
- Modify: `api/src/emails/templates.ts` — `BOOKING_ACK`
- Test: `api/tests/services/slotService.test.ts`, `api/tests/emails/templates.test.ts`

**Interfaces:**
- Consumes: `ReconcileResult` from Task 1, whose `slot.status` is `OPEN` while provisional.
- Produces: `effectsFor(before, result, players, admins)` — same signature, now returning `{ emails: [] }` for any non-finalised slot.

- [ ] **Step 1: Write the failing tests**

Add to the `describe('effectsFor', ...)` block in `api/tests/services/slotService.test.ts`, following the fixtures already at the top of that file:

```ts
  it('says nothing at all about a provisional arrangement', () => {
    const before = slot(EIGHT.map((id, i) => booking(id, i)));
    const after = { ...before, bookings: before.bookings.map((b, i) => ({ ...b, court: i < 4 ? 1 : 2 })) };
    const effects = effectsFor(before, {
      slot: after,
      promoted: [],
      courtChanges: after.bookings.map((b) => ({ playerId: b.playerId, from: null, to: b.court })),
      released: 0,
      underStrength: false,
    }, players, ['admin@example.com']);

    expect(effects.emails).toEqual([]);
  });

  it('emails the same roster once it finalises', () => {
    const before = slot(EIGHT.map((id, i) => booking(id, i, { court: i < 4 ? 1 : 2 })));
    const after = { ...before, status: 'ALLOCATED' as const, allocatedAt: '2026-09-07T18:00:00.000Z' };
    const effects = effectsFor(before, {
      slot: after, promoted: [], courtChanges: [], released: 0, underStrength: false,
    }, players, ['admin@example.com']);

    expect(effects.emails.filter((e) => e.template === 'SLOT_ALLOCATED')).toHaveLength(8);
  });
```

Use whichever roster constant that file already defines; if it has none, declare `const EIGHT = ['asha', 'cy', 'eve', 'gus', 'jo', 'hal', 'fay', 'di'];` in the block and give every id an entry in the existing `players` map.

- [ ] **Step 2: Run them and watch the first one fail**

Run: `cd api && npx vitest run tests/services/slotService.test.ts`
Expected: FAIL — `says nothing at all about a provisional arrangement` gets eight `SLOT_ALLOCATED` emails, because `firstAllocation` is computed from a status that no longer changes at that moment.

- [ ] **Step 3: Add the guard**

At the top of `effectsFor` in `api/src/services/slotService.ts`, immediately after `const after = result.slot;`:

```ts
  // Nothing is announced about a provisional arrangement. Before the cutoff a
  // slot is re-allocated on every booking, withdrawal and admin move, so an
  // email per change would be both wrong — the courts are not settled — and
  // far past the club's 300-a-day allowance. Finalisation is the one moment
  // the club hears about its courts, and `status` is what marks it.
  if (after.status !== 'ALLOCATED' && after.status !== 'UNDER_STRENGTH') {
    return { emails: [] };
  }
```

- [ ] **Step 4: Correct the acknowledgement's promise**

In `api/src/emails/templates.ts`, `BOOKING_ACK`'s confirmed branch says
`'Your court will be emailed once the session is allocated.'`. Replace with
`'Your court will be emailed when bookings close, 24 hours before the start.'`
and update the matching assertion in `api/tests/emails/templates.test.ts` if one
pins that sentence.

- [ ] **Step 5: Run the suite**

Run: `cd api && npx vitest run && npx tsc --noEmit`
Expected: green. `tells the admins when a slot is under strength` and the two allocation-email tests still pass — their fixtures already carry a finalised status; if one does not, give it `status: 'ALLOCATED'`, which is what the scenario it describes always meant.

- [ ] **Step 6: Commit**

```bash
git add api/src/services/slotService.ts api/src/emails/templates.ts api/tests
git commit -m "feat: hold every allocation email until the courts are final"
```

---

### Task 4: Give a player their court, and their court only

**Files:**
- Modify: `api/src/routes/slots.ts` — `slotDetailFor`, `myBookings`
- Test: `api/tests/routes/slots.test.ts`

**Interfaces:**
- Consumes: `loadPlayers(ids)` from `api/src/services/slotService.js`, returning `Map<string, PlayerDoc>`.
- Produces: `courtMates: { name: string; rank: number | null }[]` on both `GET /api/slots/{id}` and each row of `GET /api/me/bookings`. Task 5 renders it.

- [ ] **Step 1: Write the failing tests**

In `api/tests/routes/slots.test.ts`, change the existing `shows a confirmed player their court and their court-mates only` assertion to the structured shape, and add a `myBookings` case to the `describe('myBookings ...')` block:

```ts
  it('gives a booked player their court-mates on the card payload', async () => {
    const res = await myBookings(request());
    const row = (res.jsonBody as { bookings: { yourCourt: number | null; courtMates: { name: string }[] }[] })
      .bookings[0]!;
    expect(row.yourCourt).toBe(1);
    expect(row.courtMates.map((m) => m.name)).toEqual(['Bo']);
  });
```

Match the file's existing fixture style: it mocks Cosmos and auth at the top, so the slot the query returns must have the viewer confirmed on court 1 alongside a second confirmed player named Bo on the same court.

- [ ] **Step 2: Run and watch it fail**

Run: `cd api && npx vitest run tests/routes/slots.test.ts`
Expected: FAIL — `row.courtMates` is `undefined`; `myBookings` returns `slotSummary` plus three fields and never loads players.

- [ ] **Step 3: Make `courtMates` structured**

In `api/src/routes/slots.ts`, `slotDetailFor` currently maps court-mates to
`` `${p.name} (rank ${p.rank ?? '—'})` ``. Return objects instead, so each view
can decide how much to show:

```ts
    .map((p) => ({ name: p.name, rank: p.rank }));
```

Type the result as `{ name: string; rank: number | null }[]`.

- [ ] **Step 4: Give `myBookings` the same information**

In `myBookings`, after `mine` is built, load the players on the viewer's courts and attach their names. Extract the court-mate lookup into a small helper used by both functions rather than writing it twice:

```ts
/** The other players on a court, weakest-ranked last. Names and ranks only —
 *  a member sees their own court, never the rest of the roster. */
function matesOn(
  slot: SlotDoc, playerId: string, court: number | null, players: Map<string, PlayerDoc>,
): { name: string; rank: number | null }[] {
  if (court === null) return [];
  return slot.bookings
    .filter((b) => b.status === 'CONFIRMED' && b.court === court && b.playerId !== playerId)
    .map((b) => players.get(b.playerId))
    .filter((p): p is PlayerDoc => p !== undefined)
    .sort((a, b) => (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER))
    .map((p) => ({ name: p.name, rank: p.rank }));
}
```

In `myBookings`, collect the ids once across every slot the viewer is booked on
and make a single `loadPlayers` call — not one per slot.

- [ ] **Step 5: Run the suite**

Run: `cd api && npx vitest run && npx tsc --noEmit`
Expected: green. `never leaks another court to a non-admin` must still pass untouched — if it does not, the helper is being called with the wrong court.

- [ ] **Step 6: Commit**

```bash
git add api/src/routes/slots.ts api/tests/routes/slots.test.ts
git commit -m "feat: return a player's court-mates as names and ranks"
```

---

### Task 5: Booked, Confirmed, and the court on the card

**Files:**
- Modify: `web/pages/slots.js` — `cardState`, `PILL_ICON`, `slotCard`, `slotDetailPage`
- Modify: `web/icons.js` — add `bookmark`
- Modify: `web/style.css` — the pill palette

**Interfaces:**
- Consumes: `courtMates: { name, rank }[]` and `yourCourt` from Task 4; `cutoffAt` and `opensAt`, both already on every slot payload.
- Produces: `cardState(slot, booking, now)` returning the key `booked` before the cutoff and `confirmed` after it, for the same `CONFIRMED` booking.

- [ ] **Step 1: Split the state**

In `web/pages/slots.js`, replace the `CONFIRMED` branch of `cardState`:

```js
  if (booking?.yourStatus === 'CONFIRMED') {
    // Held versus fixed. Courts are grouped as soon as four people have booked,
    // but they are re-grouped on every change until bookings close — so a place
    // is "booked" until the cutoff passes and only then "confirmed".
    const settled = slot.cutoffAt && now >= Date.parse(slot.cutoffAt);
    const short = slot.status === 'UNDER_STRENGTH' ? ' — short of numbers' : '';
    return settled
      ? { key: 'confirmed', dot: true, text: `Confirmed${short}` }
      : { key: 'booked', dot: true, text: `Booked${short}` };
  }
```

The court leaves the pill text: it gets a row of its own in Step 3.

- [ ] **Step 2: Give the new state its icon**

In `web/icons.js`, add a `bookmark` entry beside the existing `lock`, following
the same 24×24 stroked style the file uses throughout:

```js
  bookmark: [['path', { d: 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z' }]],
```

In `web/pages/slots.js`, add `booked: 'bookmark',` to `PILL_ICON`.

- [ ] **Step 3: Replace the head-count with the court**

In `slotCard`, delete the `slot-count` row entirely and put the court in its
place — rendered only when there is one:

```js
  const court = booking?.yourCourt
    ? metaLine('users', `Court ${booking.yourCourt}`
        + (booking.courtMates?.length ? ` · ${booking.courtMates.map((m) => m.name).join(', ')}` : ''))
    : null;
```

Pass `court` into the `el('article', ...)` children where the count used to sit.
`el` must tolerate a `null` child — check how it handles the existing `mates`
variable in `slotDetailPage` before relying on it, and use the same idiom.

Delete the `confirmed`/`waiting` arithmetic from `stateAfterBooking`'s fallback
branch, which existed only to keep that count honest; keep the branch itself,
since it still supplies `yourStatus` when the re-read fails.

- [ ] **Step 4: Update the detail page**

In `slotDetailPage`, replace the `${slot.confirmed} of ${slot.capacity} booked
across ${slot.courtCount} court(s).` line with
`` `${slot.courtCount} court${slot.courtCount === 1 ? '' : 's'}.` ``, and rewrite
the `yours` sentence for the same Booked/Confirmed split:

```js
  const settled = slot.cutoffAt && Date.now() >= Date.parse(slot.cutoffAt);
  const yours = slot.yourStatus === 'CONFIRMED'
    ? slot.yourCourt
      ? `You are ${settled ? 'confirmed' : 'booked'} on court ${slot.yourCourt}.`
        + (settled ? '' : ' Courts can still change until bookings close.')
      : `You are ${settled ? 'confirmed' : 'booked'}. Courts are set once ${slot.minPerCourt} players have booked.`
    : slot.yourStatus === 'WAITLISTED' ? `You are number ${slot.waitlistPosition} on the waiting list.`
    : 'You have not booked this slot.';
```

`courtMates` is now objects, so the panel that lists them renders
`` `${m.name} (rank ${m.rank ?? '—'})` `` rather than the string itself.

- [ ] **Step 5: Give each state its own colour**

In `web/style.css`, beside the existing `.pill-*` rules:

```css
.pill-booked    { color: #8fbcff;       background: rgba(59, 130, 246, 0.16); }
```

and change these two, so that no two states a player can be in share a colour:

```css
.pill-full      { color: #e2a8b0;       background: rgba(255, 107, 129, 0.10); }
.pill-soon      { color: #9db2d6;       background: rgba(148, 163, 184, 0.14); }
```

`button.pill-full:hover` keeps its own rule — update its background to
`rgba(255, 107, 129, 0.18)` so the hover still reads as the same colour, brighter.

- [ ] **Step 6: Check it in a browser**

The web layer has no test runner. Start the demo (`npm run dev` from the repo
root, per README step 1), sign in as a member, and confirm: a slot with four or
more bookings shows `Court n · names`; the pill reads `Booked` in blue with a
bookmark; no card shows `n/m booked`; a slot past its cutoff reads `Confirmed`
in green; the detail page carries the "courts can still change" line only before
the cutoff. Fix what does not match before committing.

- [ ] **Step 7: Commit**

```bash
git add web
git commit -m "feat: show a player their court, and booked before confirmed"
```

---

### Task 6: A demo that shows it, and the docs that describe it

**Files:**
- Modify: `api/scripts/seed.ts`
- Modify: `README.md`

**Interfaces:**
- Consumes: everything above.
- Produces: a seeded database where the tomorrow-18:00 slot has enough bookings to be grouped.

- [ ] **Step 1: Seed a slot that is actually grouped**

In `api/scripts/seed.ts`, the tomorrow-18:00 slot (`2 courts × 4`) carries a
couple of bookings. Give it five confirmed players spread across the rank range
so the seeded data demonstrates a two-court grouping and a `Booked` pill on
sight. Leave the club-week-Friday slot lightly booked, so the un-grouped state
is visible too.

- [ ] **Step 2: Re-seed and look**

Run: `cd api && npm run seed`
Expected: the script reports the slots it wrote; the member view then shows one
grouped slot and one un-grouped slot.

- [ ] **Step 3: Update the README**

The README describes the booking flow step by step. Amend it where it now lies:
the passage saying courts are allocated when a slot fills or at the cutoff, and
any step that tells the reader to look for `n/m booked`. Add a short paragraph
under the booking-window section explaining that courts appear from the fourth
booking, that they can change until bookings close, and that the email arrives
at the cutoff.

- [ ] **Step 4: Full check**

Run: `cd api && npx vitest run && npx tsc --noEmit`
Expected: green.

- [ ] **Step 5: Commit**

```bash
git add api/scripts/seed.ts README.md
git commit -m "docs: describe early allocation, and seed a slot that shows it"
```

---

## Self-Review

**Spec coverage.** E1 → Task 1 Step 3. E2 → Task 1 Steps 3 and 5. E3 → Task 3.
E4 → Task 1 Steps 1 and 3 (clearing, pins preserved) and Task 2 Step 2.
E5 → Task 5 Steps 1 and 4. E6 → Task 5 Step 3, Task 4. E7 → Task 4 Step 4's
helper and the untouched `never leaks another court to a non-admin` test.
Spec §4's `dueForCutoff` claim is exercised by Task 1 Step 5's full-suite run,
which includes `tests/services/tick.test.ts`. Spec §5's table is covered by
Task 3's two new cases plus the existing effectsFor suite. Spec §6's palette is
Task 5 Steps 2 and 5. Spec §7's court row is Task 5 Step 3.

**Type consistency.** `courtMates` is `{ name: string; rank: number | null }[]`
in Task 4 and read as `m.name` / `m.rank` in Task 5. `cardState` keys are
`booked`, `confirmed`, `waiting`, `cancelled`, `soon`, `closed`, `open`, `full`
— `PILL_ICON` and the `.pill-*` rules cover all eight.
