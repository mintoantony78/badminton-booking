# Slot Cards and Booking History Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give players a weekly card view of upcoming slots with colour-coded booking state, and give both players and admins a read-only history of what already happened.

**Architecture:** Two new read-only endpoints project past slots into history rows; a new pure domain function decides what became of each booking entry. The card view rewrites the existing player slot list in place, windowing weeks in the browser over the slot list it already fetches. No data model change, no new container, no change to booking, allocation or email.

**Tech Stack:** Azure Functions v4 (HTTP only), TypeScript 5 strict, Vitest, Cosmos DB; plain HTML + ES modules in `web/` with no framework and no build step.

**Spec:** `docs/superpowers/specs/2026-09-05-slot-cards-and-history-design.md`

## Global Constraints

- **ESM with explicit extensions.** Every relative import in `api/` ends in `.js`, even from a `.ts` file. `import { outcomeOf } from '../domain/history.js'`.
- **TypeScript strict, including `noUncheckedIndexedAccess`.** Indexing an array yields `T | undefined`; you must narrow before use.
- **Admin API routes live under `manage/`, never `admin/`.** The Functions host reserves the `admin` route prefix and silently refuses to register anything beneath it. The SPA's *browser* routes stay `/admin/...` — a different namespace, served by the static host. Both appear in this plan; they are not a typo for each other.
- **`web/` has no framework, no bundler and no dependencies.** Plain ES modules, served as-is.
- **Domain files import only from within `api/src/domain/`.** `api/tests/domain/purity.test.ts` enforces this by scanning imports recursively.
- **Outcome codes cross the wire, not display strings.** The API emits `PLAYED`, `WITHDREW`, `NOT_PROMOTED`, `REMOVED`, `SLOT_CANCELLED`. The UI owns the wording.
- **Colour never carries meaning alone.** Every coloured pill carries text too.
- **History is read-only everywhere.** No endpoint added here writes anything.
- **npm scripts must not use POSIX `VAR=value command` prefixes** — these scripts run under `cmd.exe`, where that is a syntax error.
- **Never commit `api/.env` or `api/local.settings.json`.** Only the `.example` files.

---

### Task 1: The outcome domain function

**Files:**
- Create: `api/src/domain/history.ts`
- Test: `api/tests/domain/history.test.ts`

**Interfaces:**
- Consumes: `BookingEntry` and `SlotDoc` from `api/src/domain/types.js`.
- Produces: `export type HistoryOutcome = 'PLAYED' | 'NOT_PROMOTED' | 'WITHDREW' | 'REMOVED' | 'SLOT_CANCELLED'` and `export function outcomeOf(slot: Pick<SlotDoc, 'status'>, booking: Pick<BookingEntry, 'status'>): HistoryOutcome`. Task 2 imports both.

- [ ] **Step 1: Write the failing test**

Create `api/tests/domain/history.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { outcomeOf } from '../../src/domain/history.js';
import type { BookingStatus, SlotStatus } from '../../src/domain/types.js';

const on = (slotStatus: SlotStatus, bookingStatus: BookingStatus) =>
  outcomeOf({ status: slotStatus }, { status: bookingStatus });

describe('outcomeOf', () => {
  it('reports a confirmed booking on a completed slot as played', () => {
    expect(on('COMPLETED', 'CONFIRMED')).toBe('PLAYED');
  });

  it('reports a booking still on the waiting list as not promoted', () => {
    expect(on('COMPLETED', 'WAITLISTED')).toBe('NOT_PROMOTED');
  });

  it('reports a withdrawal as a withdrawal', () => {
    expect(on('COMPLETED', 'WITHDRAWN')).toBe('WITHDREW');
  });

  it('reports an admin removal as a removal', () => {
    expect(on('COMPLETED', 'REMOVED')).toBe('REMOVED');
  });

  it('reports a confirmed booking on a cancelled slot as cancelled', () => {
    expect(on('CANCELLED', 'CONFIRMED')).toBe('SLOT_CANCELLED');
  });

  // The two overlaps precedence exists to settle. Someone who left before the
  // slot was cancelled did not have a session cancelled on them, and the record
  // must not credit them with one.
  it('prefers the withdrawal over a later cancellation of the slot', () => {
    expect(on('CANCELLED', 'WITHDRAWN')).toBe('WITHDREW');
  });

  it('prefers the removal over a later cancellation of the slot', () => {
    expect(on('CANCELLED', 'REMOVED')).toBe('REMOVED');
  });

  // The tick closes past slots on a schedule, so a slot that has just finished
  // is still OPEN or ALLOCATED. History must read the same either way, or it
  // goes blank for the minutes between the slot ending and the tick running.
  it('reads a not-yet-closed past slot from the booking status alone', () => {
    expect(on('ALLOCATED', 'CONFIRMED')).toBe('PLAYED');
    expect(on('OPEN', 'WAITLISTED')).toBe('NOT_PROMOTED');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd api && npx vitest run tests/domain/history.test.ts`
Expected: FAIL — `Failed to resolve import "../../src/domain/history.js"`.

- [ ] **Step 3: Write the implementation**

Create `api/src/domain/history.ts`:

```ts
import type { BookingEntry, SlotDoc } from './types.js';

export type HistoryOutcome =
  | 'PLAYED'
  | 'NOT_PROMOTED'
  | 'WITHDREW'
  | 'REMOVED'
  | 'SLOT_CANCELLED';

/**
 * What became of one booking entry.
 *
 * The order of these tests is the whole content of this function, because the
 * cases overlap. A player who withdrew from a slot that was cancelled a week
 * later reads as "withdrew": that is the truthful record of what they did, and
 * reporting the cancellation would credit them with a session they had already
 * left. Removal is the same case seen from the admin's side.
 *
 * Only the third test consults the slot at all, so a past slot the scheduled
 * tick has not yet closed — still OPEN or ALLOCATED — is reported exactly as a
 * COMPLETED one would be.
 */
export function outcomeOf(
  slot: Pick<SlotDoc, 'status'>,
  booking: Pick<BookingEntry, 'status'>,
): HistoryOutcome {
  if (booking.status === 'WITHDRAWN') return 'WITHDREW';
  if (booking.status === 'REMOVED') return 'REMOVED';
  if (slot.status === 'CANCELLED') return 'SLOT_CANCELLED';
  if (booking.status === 'CONFIRMED') return 'PLAYED';
  return 'NOT_PROMOTED';
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd api && npx vitest run tests/domain/history.test.ts tests/domain/purity.test.ts`
Expected: PASS, 8 tests in the history file. The purity test must also pass — `history.ts` imports only `./types.js`, which is inside the domain.

- [ ] **Step 5: Commit**

```bash
git add api/src/domain/history.ts api/tests/domain/history.test.ts
git commit -m "feat: derive a booking's outcome for the history screens"
```

---

### Task 2: The two history endpoints

**Files:**
- Create: `api/src/routes/history.ts`
- Modify: `api/src/index.ts` (add one import line)
- Test: `api/tests/routes/history.test.ts`

**Interfaces:**
- Consumes: `outcomeOf` and `HistoryOutcome` from Task 1; `requireApproved` / `requireAdmin` from `../infra/auth.js`; `containers` from `../infra/cosmos.js`; `loadPlayers(ids: string[]): Promise<Map<string, PlayerDoc>>` from `../services/slotService.js`; `json` / `problem` from `../infra/http.js`.
- Produces: `GET /api/me/history` and `GET /api/manage/history`. Exported for tests: `parseRange`, `defaultPlayerRange`, `rowsFor`, `myHistory`, `clubHistory`, `MAX_RANGE_DAYS`. Tasks 4 and 5 consume the HTTP responses.

**Background the implementer needs:**

- Query parameters are read with `new URL(req.url).searchParams`, matching `listPlayers` in `api/src/routes/admin-players.ts`. This is why the test request fixture below carries a full absolute URL rather than a path.
- Route registration uses `app.http(...)` at the bottom of the route file, and the file is pulled in by an import in `api/src/index.ts` — a route file that nothing imports registers nothing.
- The cosmos mock below supplies only `containers`, even though this route reaches `loadPlayers` in `slotService.ts`, which itself imports `readSlot`, `withEtagRetry` and `writeSlot` from the same module. That is deliberate and already proven: `api/tests/routes/slots.test.ts` mocks it the same way and passes, because Vitest resolves a mocked export only when something actually reads it, and none of those three is called on this path. If a run ever does complain about a missing export, add the named key to the factory rather than un-mocking the module.

- [ ] **Step 1: Write the failing test**

Create `api/tests/routes/history.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { queryMock, playersQueryMock } = vi.hoisted(() => ({
  queryMock: vi.fn(), playersQueryMock: vi.fn(),
}));
vi.mock('../../src/infra/cosmos.js', () => ({
  containers: {
    slots: { items: { query: queryMock } },
    players: { items: { query: playersQueryMock } },
  },
}));

const { requireApprovedMock, requireAdminMock } = vi.hoisted(() => ({
  requireApprovedMock: vi.fn(), requireAdminMock: vi.fn(),
}));
vi.mock('../../src/infra/auth.js', () => ({
  requireApproved: requireApprovedMock,
  requireAdmin: requireAdminMock,
}));

import { myHistory, clubHistory, parseRange, MAX_RANGE_DAYS } from '../../src/routes/history.js';
import type { BookingEntry, PlayerDoc, SlotDoc } from '../../src/domain/types.js';
import type { HttpRequest } from '@azure/functions';

const req = (query = '') =>
  ({ url: `http://localhost/api/history${query}` }) as unknown as HttpRequest;

function booking(playerId: string, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId, bookedAt: '2026-08-01T10:00:00.000Z', status: 'CONFIRMED',
    court: null, pinned: false, withdrawnAt: null, removedBy: null, ...over,
  };
}

function player(id: string, name: string): PlayerDoc {
  return {
    id, email: `${id}@example.com`, name, rank: 10, categoryId: 'cat',
    status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z',
  };
}

const past: SlotDoc = {
  id: 's-past', venueId: 'venue-a', venueName: 'Riverside Sports Hall',
  startsAt: '2026-08-12T18:00:00.000Z', endsAt: '2026-08-12T20:00:00.000Z',
  courtCount: 2, maxPerCourt: 4, minPerCourt: 4,
  status: 'COMPLETED', allocatedAt: '2026-08-10T00:00:00.000Z', courtsReleased: 0,
  bookings: [
    booking('bo', { court: 2 }),
    booking('cleo', { status: 'WAITLISTED', bookedAt: '2026-08-02T10:00:00.000Z' }),
    // Withdraw, then re-book: two entries for one player on one slot. Entries
    // are addressed by index, so this is legitimate state, and history must
    // show both.
    booking('dev', { status: 'WITHDRAWN', withdrawnAt: '2026-08-05T00:00:00.000Z' }),
    booking('dev', { court: 1, bookedAt: '2026-08-06T10:00:00.000Z' }),
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  queryMock.mockReturnValue({ fetchAll: async () => ({ resources: [past] }) });
  playersQueryMock.mockReturnValue({
    fetchAll: async () => ({ resources: [player('bo', 'Bo'), player('dev', 'Dev'), player('cleo', 'Cleo')] }),
  });
  requireApprovedMock.mockResolvedValue({ player: player('dev', 'Dev') });
  requireAdminMock.mockResolvedValue({ player: { ...player('ada', 'Ada'), isAdmin: true } });
});

describe('parseRange', () => {
  const fallback = { from: '2025-01-01', to: '2025-12-31' };

  it('uses the fallback only when both bounds are absent', () => {
    expect(parseRange(null, null, fallback)).toEqual({ range: fallback });
  });

  it('requires both bounds once either is supplied', () => {
    expect(parseRange('2026-01-01', null, fallback)).toEqual({ error: 'from and to are required' });
  });

  it('rejects a missing range where there is no fallback', () => {
    expect(parseRange(null, null, null)).toEqual({ error: 'from and to are required' });
  });

  it('rejects a malformed date', () => {
    expect(parseRange('01/01/2026', '2026-01-02', null))
      .toEqual({ error: 'from and to must be YYYY-MM-DD dates' });
  });

  it('rejects a date that looks right but does not exist', () => {
    expect(parseRange('2026-02-30', '2026-03-01', null))
      .toEqual({ error: 'from and to must be YYYY-MM-DD dates' });
  });

  it('rejects a reversed range', () => {
    expect(parseRange('2026-03-01', '2026-02-01', null))
      .toEqual({ error: 'from must not be after to' });
  });

  it('accepts a range of exactly the cap, counted inclusively', () => {
    expect(parseRange('2025-09-05', '2026-09-05', null))
      .toEqual({ range: { from: '2025-09-05', to: '2026-09-05' } });
  });

  it('rejects a range one day over the cap', () => {
    expect(parseRange('2025-09-04', '2026-09-05', null))
      .toEqual({ error: `range must not exceed ${MAX_RANGE_DAYS} days` });
  });
});

describe('myHistory', () => {
  it('returns only the caller’s own entries, both of them, oldest booking first', async () => {
    const res = await myHistory(req('?from=2026-08-01&to=2026-08-31'));
    expect(res.status).toBe(200);
    const body = res.jsonBody as { from: string; to: string; rows: unknown[] };
    expect(body.rows).toEqual([
      {
        slotId: 's-past', startsAt: '2026-08-12T18:00:00.000Z', endsAt: '2026-08-12T20:00:00.000Z',
        venueName: 'Riverside Sports Hall', bookedAt: '2026-08-01T10:00:00.000Z',
        outcome: 'WITHDREW', court: null,
      },
      {
        slotId: 's-past', startsAt: '2026-08-12T18:00:00.000Z', endsAt: '2026-08-12T20:00:00.000Z',
        venueName: 'Riverside Sports Hall', bookedAt: '2026-08-06T10:00:00.000Z',
        outcome: 'PLAYED', court: 1,
      },
    ]);
  });

  it('echoes the range it used', async () => {
    const res = await myHistory(req('?from=2026-08-01&to=2026-08-31'));
    expect(res.jsonBody).toMatchObject({ from: '2026-08-01', to: '2026-08-31' });
  });

  it('defaults to a range when none is given, rather than failing', async () => {
    const res = await myHistory(req());
    expect(res.status).toBe(200);
  });

  it('rejects a bad range with the message from the design', async () => {
    const res = await myHistory(req('?from=2026-03-01&to=2026-02-01'));
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'from must not be after to' });
  });

  it('refuses a caller the approved guard rejects', async () => {
    requireApprovedMock.mockResolvedValue({ response: { status: 403, jsonBody: { error: 'nope' } } });
    const res = await myHistory(req('?from=2026-08-01&to=2026-08-31'));
    expect(res.status).toBe(403);
    expect(queryMock).not.toHaveBeenCalled();
  });
});

describe('clubHistory', () => {
  it('names every player and drops the court on non-played rows', async () => {
    const res = await clubHistory(req('?from=2026-08-01&to=2026-08-31'));
    expect(res.status).toBe(200);
    const { rows } = res.jsonBody as { rows: Array<Record<string, unknown>> };
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => [r.playerName, r.outcome, r.court])).toEqual([
      ['Bo', 'PLAYED', 2],
      ['Cleo', 'NOT_PROMOTED', null],
      ['Dev', 'WITHDREW', null],
      ['Dev', 'PLAYED', 1],
    ]);
  });

  it('filters to one player when asked', async () => {
    const res = await clubHistory(req('?from=2026-08-01&to=2026-08-31&playerId=bo'));
    const { rows } = res.jsonBody as { rows: Array<Record<string, unknown>> };
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ playerId: 'bo', playerName: 'Bo' });
  });

  it('requires a range, unlike the player route', async () => {
    const res = await clubHistory(req());
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'from and to are required' });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('refuses a non-admin without reading any slot', async () => {
    requireAdminMock.mockResolvedValue({ response: { status: 403, jsonBody: { error: 'admins only' } } });
    const res = await clubHistory(req('?from=2026-08-01&to=2026-08-31'));
    expect(res.status).toBe(403);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('falls back to the player id when a player document has gone', async () => {
    playersQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
    const res = await clubHistory(req('?from=2026-08-01&to=2026-08-31&playerId=bo'));
    const { rows } = res.jsonBody as { rows: Array<Record<string, unknown>> };
    expect(rows[0]).toMatchObject({ playerName: 'bo' });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd api && npx vitest run tests/routes/history.test.ts`
Expected: FAIL — `Failed to resolve import "../../src/routes/history.js"`.

- [ ] **Step 3: Write the implementation**

Create `api/src/routes/history.ts`:

```ts
import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { containers } from '../infra/cosmos.js';
import { requireAdmin, requireApproved } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import { outcomeOf, type HistoryOutcome } from '../domain/history.js';
import { loadPlayers } from '../services/slotService.js';
import type { BookingEntry, SlotDoc } from '../domain/types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The slots container is partitioned by /id, so every query over it fans out
 * across every slot the club has ever held. This cap is where that cost is
 * bounded. 366 rather than 365 so "the last full year" is always expressible.
 */
export const MAX_RANGE_DAYS = 366;

export interface DateRange {
  from: string;
  to: string;
}

export interface HistoryRow {
  slotId: string;
  startsAt: string;
  endsAt: string;
  venueName: string;
  bookedAt: string;
  outcome: HistoryOutcome;
  court: number | null;
  playerId: string;
}

/**
 * Validate a YYYY-MM-DD range, or fall back when both bounds are absent and a
 * fallback is offered. Supplying one bound and not the other is an error rather
 * than a half-default: a range with one end silently chosen for you is the kind
 * of thing that quietly returns the wrong rows.
 */
export function parseRange(
  from: string | null,
  to: string | null,
  fallback: DateRange | null,
): { range: DateRange } | { error: string } {
  if (from === null && to === null) {
    return fallback === null ? { error: 'from and to are required' } : { range: fallback };
  }
  if (from === null || to === null) return { error: 'from and to are required' };
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
    return { error: 'from and to must be YYYY-MM-DD dates' };
  }

  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  // Date.parse silently rolls a well-shaped but impossible date such as
  // 2026-02-30 forward into the next month rather than rejecting it, so a NaN
  // check alone cannot catch it — only month overflow (2026-13-01) yields NaN.
  // Round-tripping back to an ISO date and comparing against the input does.
  if (
    Number.isNaN(start) || Number.isNaN(end)
    || new Date(start).toISOString().slice(0, 10) !== from
    || new Date(end).toISOString().slice(0, 10) !== to
  ) {
    return { error: 'from and to must be YYYY-MM-DD dates' };
  }
  if (start > end) return { error: 'from must not be after to' };

  const days = Math.round((end - start) / DAY_MS) + 1;
  if (days > MAX_RANGE_DAYS) return { error: `range must not exceed ${MAX_RANGE_DAYS} days` };

  return { range: { from, to } };
}

/** The last twelve months, used when a player asks for their history unqualified. */
export function defaultPlayerRange(now: Date): DateRange {
  const to = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - 365 * DAY_MS).toISOString().slice(0, 10);
  return { from, to };
}

/**
 * Two predicates, deliberately: endsAt establishes that the slot is past,
 * startsAt bounds the requested range, because the date a history row shows is
 * the slot's start. Cancelled slots are included — a cancelled session is part
 * of what happened.
 */
async function pastSlotsIn(range: DateRange): Promise<SlotDoc[]> {
  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: 'SELECT * FROM c WHERE c.endsAt < @now AND c.startsAt >= @from AND c.startsAt <= @to ORDER BY c.startsAt DESC',
    parameters: [
      { name: '@now', value: new Date().toISOString() },
      { name: '@from', value: `${range.from}T00:00:00.000Z` },
      { name: '@to', value: `${range.to}T23:59:59.999Z` },
    ],
  }).fetchAll();
  return resources;
}

/**
 * One row per booking entry, not per slot: a player may hold two entries on one
 * slot after withdrawing and re-booking, and both are part of their record.
 */
export function rowsFor(slots: SlotDoc[], keep: (b: BookingEntry) => boolean): HistoryRow[] {
  const rows: HistoryRow[] = [];
  for (const slot of slots) {
    for (const entry of slot.bookings) {
      if (!keep(entry)) continue;
      const outcome = outcomeOf(slot, entry);
      rows.push({
        slotId: slot.id,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        venueName: slot.venueName,
        bookedAt: entry.bookedAt,
        outcome,
        // A court number on a slot someone withdrew from is noise, so it is
        // reported only where it means something.
        court: outcome === 'PLAYED' ? entry.court : null,
        playerId: entry.playerId,
      });
    }
  }
  return rows;
}

export async function myHistory(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireApproved(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const params = new URL(req.url).searchParams;
  const parsed = parseRange(params.get('from'), params.get('to'), defaultPlayerRange(new Date()));
  if ('error' in parsed) return problem(400, parsed.error);
  const { range } = parsed;

  const slots = await pastSlotsIn(range);
  const rows = rowsFor(slots, (b) => b.playerId === who.id)
    .sort((a, b) => b.startsAt.localeCompare(a.startsAt) || a.bookedAt.localeCompare(b.bookedAt))
    .map((r) => ({
      slotId: r.slotId,
      startsAt: r.startsAt,
      endsAt: r.endsAt,
      venueName: r.venueName,
      bookedAt: r.bookedAt,
      outcome: r.outcome,
      court: r.court,
    }));

  return json(200, { from: range.from, to: range.to, rows });
}

export async function clubHistory(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const params = new URL(req.url).searchParams;
  const parsed = parseRange(params.get('from'), params.get('to'), null);
  if ('error' in parsed) return problem(400, parsed.error);
  const { range } = parsed;
  const playerId = params.get('playerId');

  const slots = await pastSlotsIn(range);
  const base = rowsFor(slots, (b) => playerId === null || b.playerId === playerId);
  const players = await loadPlayers(base.map((r) => r.playerId));

  const rows = base
    .map((r) => ({ ...r, playerName: players.get(r.playerId)?.name ?? r.playerId }))
    .sort((a, b) =>
      b.startsAt.localeCompare(a.startsAt)
      || a.playerName.localeCompare(b.playerName)
      || a.bookedAt.localeCompare(b.bookedAt));

  return json(200, { from: range.from, to: range.to, rows });
}

// `manage/`, not `admin/`: the Functions host reserves the admin prefix and
// refuses to register any route beneath it.
app.http('myHistory', { methods: ['GET'], route: 'me/history', authLevel: 'anonymous', handler: myHistory });
app.http('clubHistory', { methods: ['GET'], route: 'manage/history', authLevel: 'anonymous', handler: clubHistory });
```

- [ ] **Step 4: Register the route file**

Add one line to `api/src/index.ts`, after the `admin-roster.js` import and before `cron.js`:

```ts
import './routes/history.js';
```

A route file nothing imports registers nothing, and the unit tests will not notice — they import the handlers directly.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `cd api && npx vitest run && npx tsc --noEmit`
Expected: the whole suite passes (253 previously passing tests, plus 9 from Task 1 and 18 here), and `tsc` reports nothing.

- [ ] **Step 6: Prove both routes actually register**

Unit tests call handlers directly and cannot see a route the host refuses. Start the host and read its function list:

```bash
cd api && npm run build && func start --port 7071
```

Expected in the startup output: `myHistory: [GET] http://localhost:7071/api/me/history` and `clubHistory: [GET] http://localhost:7071/api/manage/history`, and **no** line reading `The specified route conflicts with one or more built in routes`. Stop the host once both appear.

If a route is missing, the cause is almost certainly the reserved prefix — check it says `manage/` and not `admin/`.

- [ ] **Step 7: Commit**

```bash
git add api/src/routes/history.ts api/src/index.ts api/tests/routes/history.test.ts
git commit -m "feat: player and club booking history endpoints"
```

---

### Task 3: Seed past slots and a current-week slot

**Files:**
- Modify: `api/scripts/seed.ts`
- Modify: `README.md` (the list of what the seed creates)

**Interfaces:**
- Consumes: `SlotDoc` and `BookingEntry` from `api/src/domain/types.js`; the existing `daysFromNow(days, hour)` helper in the same file, which already accepts negative day offsets.
- Produces: seeded data that Tasks 4, 5 and 6 need in order to show anything at all.

**Why this task exists:** the seed currently creates two *future* slots. Both history screens would render empty, and the card view would open on an empty current week, so none of the three screens could be verified. This task is a prerequisite for the three that follow, not a nicety.

- [ ] **Step 1: Add a booking helper and the past slots**

In `api/scripts/seed.ts`, add these two helpers directly below `daysFromNow`:

```ts
/**
 * Days from today to the Sunday that ends the current week; 0 on a Sunday.
 *
 * The card view opens on the current week, so a slot seeded a *fixed* number of
 * days ahead lands in next week whenever the seed runs late in the week — and
 * the demo then opens on "No slots this week", which is the one thing this slot
 * exists to prevent. Anchoring to the end of the current week is correct on
 * every weekday. (Seeding on a Sunday after 18:00 UTC puts this slot marginally
 * in the past; the slot seven days out still gives the navigator something to
 * find.)
 */
function daysToEndOfWeek(): number {
  const dow = new Date().getUTCDay(); // Sunday = 0
  return dow === 0 ? 0 : 7 - dow;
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
```

and extend the type import at the top of the file:

```ts
import type { BookingEntry, CategoryDoc, EmailIndexDoc, PlayerDoc, SlotDoc, VenueDoc } from '../src/domain/types.js';
```

- [ ] **Step 2: Add three slots to the `slots` array**

Append these to the existing `const slots: SlotDoc[] = [...]`, after the two slots already there:

```ts
    {
      // Current week, so the card view opens on something rather than on
      // "No slots this week". Capacity 8, two seeded players already on it.
      // The slot seven days out is always in the *next* week, whatever weekday
      // it is today, so Next › always has something to show.
      id: `slot_${daysFromNow(daysToEndOfWeek(), 18).replace(/[:.]/g, '')}_venue-a`,
      venueId: 'venue-a', venueName: 'Riverside Sports Hall',
      startsAt: daysFromNow(daysToEndOfWeek(), 18), endsAt: daysFromNow(daysToEndOfWeek(), 20),
      courtCount: 2, maxPerCourt: 4, minPerCourt: 4,
      status: 'OPEN', allocatedAt: null, courtsReleased: 0,
      bookings: [entry('p_bo', 'CONFIRMED'), entry('p_cleo', 'CONFIRMED')],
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
```

- [ ] **Step 3: Run the seed and verify it lands**

Ensure Docker and the Cosmos emulator are up (`docker compose up -d` at the repo root, per the README), then:

```bash
cd api && npm run seed
```

Expected: five `slot ready:` lines. Three slots are new — one inside the current week, and two in the past (six and thirteen days ago).

- [ ] **Step 4: Update the README**

In `README.md`, find the section listing what the seed creates and replace the two-slot description with all five, keeping the existing wording style:

```markdown
- **Five slots at Riverside Sports Hall:**
  - **in 2 days** — 2 courts, capacity 8, with Bo and Cleo already confirmed, so
    the card view opens on a non-empty current week
  - **in 7 days** — 2 courts, capacity 8. Fills with exactly the eight non-admin
    players and demonstrates rank-grouped court allocation
  - **in 14 days** — 1 court, capacity 5. A sixth booker overflows to the
    waiting list
  - **6 days ago** — completed, and the source of four history outcomes:
    played, not promoted, withdrew and removed by admin. Dev appears twice,
    having withdrawn and re-booked
  - **13 days ago** — cancelled. Bo reads "Slot cancelled"; Dev, who withdrew
    first, still reads "Withdrew"
```

- [ ] **Step 5: Commit**

```bash
git add api/scripts/seed.ts README.md
git commit -m "feat: seed past and current-week slots so history has something to show"
```

---

### Task 4: The player history screen

**Files:**
- Create: `web/pages/history.js`
- Modify: `web/app.js` (route and nav link)

**Interfaces:**
- Consumes: `GET /api/me/history?from=&to=` from Task 2, returning `{ from, to, rows: [{ slotId, startsAt, endsAt, venueName, bookedAt, outcome, court }] }`; `get` from `/api.js`; `el` from `/app.js`.
- Produces: `export async function historyPage(): Promise<HTMLElement>`, imported dynamically by `web/app.js`.

- [ ] **Step 1: Write the page**

Create `web/pages/history.js`:

```js
import { get, ApiError } from '/api.js';
import { el } from '/app.js';

// The API sends codes, not sentences, so the wording lives here and can change
// without touching a route.
export const OUTCOME_TEXT = {
  PLAYED: 'Played',
  NOT_PROMOTED: 'Not promoted',
  WITHDREW: 'Withdrew',
  REMOVED: 'Removed by admin',
  SLOT_CANCELLED: 'Slot cancelled',
};

export const day = (iso) => new Date(iso).toLocaleDateString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
});

export const isoDay = (date) => date.toISOString().slice(0, 10);

export function daysAgo(n) {
  return isoDay(new Date(Date.now() - n * 24 * 60 * 60 * 1000));
}

export function historyTable(rows, columns) {
  if (rows.length === 0) {
    return el('p', { class: 'muted' }, 'Nothing in this date range.');
  }
  return el('table', {},
    el('thead', {}, el('tr', {}, columns.map((c) => el('th', {}, c.label)))),
    el('tbody', {}, rows.map((r) => el('tr', {}, columns.map((c) => el('td', {}, c.cell(r)))))));
}

export async function historyPage() {
  const from = el('input', { type: 'date', value: daysAgo(365) });
  const to = el('input', { type: 'date', value: isoDay(new Date()) });
  const body = el('div', {}, el('p', { class: 'muted' }, 'Loading…'));
  const message = el('p', { class: 'muted' }, '');

  const columns = [
    { label: 'Date', cell: (r) => day(r.startsAt) },
    { label: 'Venue', cell: (r) => r.venueName },
    { label: 'Outcome', cell: (r) => OUTCOME_TEXT[r.outcome] ?? r.outcome },
    { label: 'Court', cell: (r) => (r.court == null ? '—' : String(r.court)) },
  ];

  const load = async () => {
    message.className = 'muted';
    message.textContent = '';
    try {
      const { rows } = await get(`/me/history?from=${from.value}&to=${to.value}`);
      body.replaceChildren(historyTable(rows, columns));
    } catch (e) {
      // A 400 here is the range validation talking, and the message names the
      // problem — show it rather than blanking the table.
      message.className = 'error';
      message.textContent = e instanceof ApiError ? e.detail : String(e);
    }
  };

  from.addEventListener('change', load);
  to.addEventListener('change', load);
  await load();

  return el('div', {},
    el('h2', {}, 'Your history'),
    el('p', { class: 'muted' }, 'Every slot you booked, including ones you withdrew from.'),
    el('div', { class: 'filters' }, 'From ', from, ' To ', to),
    message,
    body);
}
```

- [ ] **Step 2: Add the route and the nav link**

In `web/app.js`, inside `drawNav()`, add the History link after the Slots link:

```js
  const links = [
    el('a', { href: '/', onclick: linkTo('/') }, 'Slots'),
    el('a', { href: '/history', onclick: linkTo('/history') }, 'History'),
  ];
```

In `renderRoute()`, add this branch immediately before the `path.startsWith('/admin')` branch:

```js
  if (path === '/history') {
    const { historyPage } = await import('/pages/history.js');
    return render(await historyPage());
  }
```

- [ ] **Step 3: Verify in the browser**

With the demo running (Cosmos emulator, `func start --port 7071`, and the SWA CLI on 4280 — see the README), sign in as `dev@example.com` and open http://localhost:4280/history.

Expected: two rows from the completed slot six days ago — `Withdrew` with an em dash for the court, then `Played` on court 2 — and one `Withdrew` row from the cancelled slot thirteen days ago. Dev's cancelled-slot row must read **Withdrew**, not Slot cancelled: that is the precedence rule visible on screen.

Then narrow the From date to three days ago and confirm the table empties to "Nothing in this date range."

- [ ] **Step 4: Commit**

```bash
git add web/pages/history.js web/app.js
git commit -m "feat: player booking history screen"
```

---

### Task 5: The admin history screen

**Files:**
- Create: `web/pages/admin-history.js`
- Modify: `web/app.js` (route)
- Modify: `web/pages/admin.js` (link from the console)

**Interfaces:**
- Consumes: `GET /api/manage/history?from=&to=&playerId=` from Task 2, returning rows that additionally carry `playerId` and `playerName`; `GET /api/manage/players` returning `{ players: [{ id, name, ... }] }`; `OUTCOME_TEXT`, `day`, `isoDay`, `daysAgo` and `historyTable` exported by `web/pages/history.js` in Task 4.
- Produces: `export async function adminHistoryPage(): Promise<HTMLElement>`.

**Note:** this screen reuses Task 4's helpers by importing them rather than restating them. Two copies of the outcome wording would drift.

- [ ] **Step 1: Write the page**

Create `web/pages/admin-history.js`:

```js
import { get, ApiError } from '/api.js';
import { el } from '/app.js';
import { OUTCOME_TEXT, day, isoDay, daysAgo, historyTable } from '/pages/history.js';

export async function adminHistoryPage() {
  const { players } = await get('/manage/players');

  const from = el('input', { type: 'date', value: daysAgo(30) });
  const to = el('input', { type: 'date', value: isoDay(new Date()) });

  const who = el('select', {}, el('option', { value: '' }, 'All players'),
    ...[...players]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => el('option', { value: p.id }, p.name)));

  const body = el('div', {}, el('p', { class: 'muted' }, 'Loading…'));
  const message = el('p', { class: 'muted' }, '');

  const columns = [
    { label: 'Date', cell: (r) => day(r.startsAt) },
    { label: 'Player', cell: (r) => r.playerName },
    { label: 'Venue', cell: (r) => r.venueName },
    { label: 'Outcome', cell: (r) => OUTCOME_TEXT[r.outcome] ?? r.outcome },
    { label: 'Court', cell: (r) => (r.court == null ? '—' : String(r.court)) },
  ];

  const load = async () => {
    message.className = 'muted';
    message.textContent = '';
    try {
      const player = who.value ? `&playerId=${encodeURIComponent(who.value)}` : '';
      const { rows } = await get(`/manage/history?from=${from.value}&to=${to.value}${player}`);
      body.replaceChildren(historyTable(rows, columns));
    } catch (e) {
      message.className = 'error';
      message.textContent = e instanceof ApiError ? e.detail : String(e);
    }
  };

  for (const control of [from, to, who]) control.addEventListener('change', load);
  await load();

  return el('section', { class: 'card' },
    el('h2', {}, 'Club history'),
    el('p', { class: 'muted' }, 'Every booking, including withdrawals and removals. Read-only.'),
    el('div', { class: 'filters' }, 'From ', from, ' To ', to, ' Player ', who),
    message,
    body);
}
```

- [ ] **Step 2: Add the route**

In `web/app.js`'s `renderRoute()`, add this **before** the existing `path.startsWith('/admin')` branch — that branch would otherwise swallow it:

```js
  if (path === '/admin/history') {
    const { adminHistoryPage } = await import('/pages/admin-history.js');
    return render(await adminHistoryPage());
  }
```

- [ ] **Step 3: Link it from the admin console**

In `web/pages/admin.js`, change the final `return` of `adminPage()` to put a link above the sections:

```js
  const [players, slots] = await Promise.all([playersSection(reload), slotsSection(reload)]);
  return el('div', {},
    el('div', { class: 'filters' },
      el('button', { onclick: () => navigate('/admin/history') }, 'Club history')),
    players, slots);
```

- [ ] **Step 4: Verify in the browser**

Sign in as `admin@example.com`, open the Admin console, and click **Club history**.

Expected at the default 30-day range: **eight rows**, because that range covers both past slots. Six come from the completed slot six days ago (Bo played court 1, Cleo played court 1, Dev withdrew, Dev played court 2, Eze not promoted, Fay removed by admin) and two from the cancelled slot thirteen days ago (Bo — slot cancelled; Dev — withdrew). They are ordered by date descending, then player name, so the six-day-ago rows come first.

Choosing **Dev** in the player dropdown must reduce it to Dev's three rows. Then narrow **From** to ten days ago: the cancelled slot's two rows must disappear, leaving the completed slot's six.

- [ ] **Step 5: Commit**

```bash
git add web/pages/admin-history.js web/app.js web/pages/admin.js
git commit -m "feat: club-wide booking history for admins"
```

---

### Task 6: The weekly card view

**Files:**
- Modify: `web/pages/slots.js` (replace `slotsPage`; leave `slotDetailPage` untouched)
- Modify: `web/style.css` (card grid, pills, `--warn` token)

**Interfaces:**
- Consumes: `GET /api/slots` returning `{ slots: [slotSummary] }` and `GET /api/me/bookings` returning `{ bookings: [slotSummary + yourStatus + yourCourt + waitlistPosition] }`, both unchanged; `el` and `navigate` from `/app.js`.
- Produces: a rewritten `slotsPage()`. No other module imports it beyond `web/app.js`, which already does.

**Two things the implementer must not get wrong:**

1. **Cancelled slots reach this page only through `/me/bookings`.** `GET /api/slots` filters them out (`c.status != "CANCELLED"`), but `GET /api/me/bookings` does not, and an earlier design decision — pinned by a test — says a cancelled slot must stay visible to whoever booked it. The two lists are therefore merged by slot id, with the booking payload supplying any slot the first list omits. Building the grid from `/api/slots` alone would silently drop a cancelled slot out from under the person who booked it.
2. **Week arithmetic happens on London calendar dates as plain strings, never on timestamps.** A slot's London calendar date comes from `Intl`; the Monday of its week is then found by arithmetic on that date alone, in UTC, where no DST transition exists. Doing it on instants shifts slots into the wrong week twice a year.

- [ ] **Step 1: Rewrite `slotsPage`**

In `web/pages/slots.js`, keep the existing imports and the `when` helper, keep `slotDetailPage` exactly as it is, and replace the whole of `slotsPage` with:

```js
// A slot's calendar date as London sees it. en-CA gives YYYY-MM-DD.
const londonDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
});
const dayOf = (iso) => londonDay.format(new Date(iso));

// All week arithmetic is on plain calendar dates in UTC, which has no DST, so
// no slot can be pushed into a neighbouring week by a clock change.
function addDays(dayStr, n) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

function mondayOf(dayStr) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return addDays(dayStr, -((t.getUTCDay() + 6) % 7)); // Mon = 0 … Sun = 6
}

function labelDay(dayStr, withMonth) {
  return new Date(`${dayStr}T12:00:00Z`).toLocaleDateString('en-GB', {
    timeZone: 'UTC', weekday: 'short', day: 'numeric',
    ...(withMonth ? { month: 'short' } : {}),
  });
}

function weekLabel(monday) {
  const sunday = addDays(monday, 6);
  const spansMonths = monday.slice(0, 7) !== sunday.slice(0, 7);
  return `${labelDay(monday, spansMonths)} – ${labelDay(sunday, true)}`;
}

export function cardState(slot, booking) {
  if (slot.status === 'CANCELLED') return { key: 'cancelled', dot: true, text: 'Cancelled' };
  if (booking?.yourStatus === 'CONFIRMED') {
    return {
      key: 'confirmed', dot: true,
      text: booking.yourCourt ? `Confirmed — court ${booking.yourCourt}` : 'Confirmed',
    };
  }
  if (booking?.yourStatus === 'WAITLISTED') {
    return { key: 'waiting', dot: true, text: `Waiting #${booking.waitlistPosition}` };
  }
  if (slot.confirmed >= slot.capacity) {
    return { key: 'full', dot: false, text: 'Full — join waiting list' };
  }
  return { key: 'open', dot: false, text: 'Book' };
}

const timeRange = (slot) => {
  const opts = { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' };
  return `${new Date(slot.startsAt).toLocaleTimeString('en-GB', opts)}–`
    + `${new Date(slot.endsAt).toLocaleTimeString('en-GB', opts)}`;
};

const dateLine = (slot) => new Date(slot.startsAt).toLocaleDateString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short',
});

function slotCard(slot, booking) {
  const state = cardState(slot, booking);
  return el('article', {
    class: `slot-card slot-${state.key}`,
    onclick: () => navigate(`/slots/${slot.id}`),
  },
    el('div', { class: 'slot-when' }, dateLine(slot)),
    el('div', { class: 'muted' }, timeRange(slot)),
    el('div', { class: 'muted' }, slot.venueName),
    el('div', { class: 'slot-count' },
      `${slot.confirmed}/${slot.capacity} booked${slot.waiting ? ` · ${slot.waiting} waiting` : ''}`),
    el('span', { class: `pill pill-${state.key}` },
      state.dot ? el('span', { class: 'dot' }, '●') : null, state.text));
}

export async function slotsPage() {
  const [{ slots }, { bookings }] = await Promise.all([get('/slots'), get('/me/bookings')]);

  // /slots omits cancelled slots; /me/bookings does not. Merging on id keeps a
  // cancelled slot visible to the person who booked it, which an earlier design
  // decision requires and a backend test pins.
  const byId = new Map(slots.map((s) => [s.id, { slot: s, booking: undefined }]));
  for (const b of bookings) {
    const existing = byId.get(b.id);
    byId.set(b.id, { slot: existing?.slot ?? b, booking: b });
  }
  const all = [...byId.values()].sort((a, b) => a.slot.startsAt.localeCompare(b.slot.startsAt));

  const weekParam = new URLSearchParams(location.search).get('week');
  const monday = /^\d{4}-\d{2}-\d{2}$/.test(weekParam ?? '')
    ? mondayOf(weekParam)
    : mondayOf(dayOf(new Date().toISOString()));
  const sunday = addDays(monday, 6);

  const inWeek = all.filter((row) => {
    const d = dayOf(row.slot.startsAt);
    return d >= monday && d <= sunday;
  });

  // Venue options come from every loaded slot, not just this week's, so that
  // paging between weeks does not silently change what you can filter by.
  const venues = [...new Set(all.map((row) => row.slot.venueName))].sort();
  const venue = el('select', {}, el('option', { value: '' }, 'All venues'),
    ...venues.map((v) => el('option', { value: v }, v)));
  const show = el('select', {},
    el('option', { value: 'all' }, 'All slots'),
    el('option', { value: 'mine' }, 'My bookings'),
    el('option', { value: 'open' }, 'Available to book'));

  const grid = el('div', { class: 'slot-grid' });

  const draw = () => {
    const visible = inWeek.filter(({ slot, booking }) => {
      if (venue.value && slot.venueName !== venue.value) return false;
      if (show.value === 'mine') return booking !== undefined;
      if (show.value === 'open') {
        return booking === undefined && slot.status !== 'CANCELLED' && slot.confirmed < slot.capacity;
      }
      return true;
    });

    if (visible.length === 0) {
      // The two empty states have different remedies — page to another week, or
      // widen the filter — so they must not share a message.
      grid.replaceChildren(el('p', { class: 'muted' },
        inWeek.length === 0 ? 'No slots this week.' : 'No slots match these filters.'));
      return;
    }
    grid.replaceChildren(...visible.map(({ slot, booking }) => slotCard(slot, booking)));
  };

  venue.addEventListener('change', draw);
  show.addEventListener('change', draw);
  draw();

  return el('div', {},
    el('h2', {}, 'Upcoming slots'),
    el('div', { class: 'weeknav' },
      el('button', { onclick: () => navigate(`/?week=${addDays(monday, -7)}`) }, '‹ Prev'),
      el('span', { class: 'weeklabel' }, weekLabel(monday)),
      el('button', { onclick: () => navigate(`/?week=${addDays(monday, 7)}`) }, 'Next ›')),
    el('div', { class: 'filters' }, venue, show),
    grid);
}
```

- [ ] **Step 2: Add the styles**

In `web/style.css`, add `--warn: #fbbf24;` to the `:root` block immediately after the `--danger` line. Then append this at the end of the file, before the `@media (prefers-reduced-motion: reduce)` block:

```css
/* ---------- week navigator, filters and slot cards ---------- */

.weeknav {
  display: flex;
  align-items: center;
  gap: var(--gap);
  margin-bottom: 0.9rem;
}

.weeklabel { font-weight: 620; }

.filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 1rem;
}

.filters select,
.filters input {
  font: inherit;
  font-size: 0.9rem;
  color: var(--text);
  padding: 0.4rem 0.6rem;
  border: 1px solid var(--stroke);
  border-radius: 10px;
  background: rgba(0, 0, 0, 0.28);
}

.slot-grid {
  display: grid;
  gap: var(--gap);
  grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr));
}

.slot-card {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  padding: 1rem 1.1rem;
  border: 1px solid var(--stroke);
  border-radius: var(--radius);
  background: rgba(0, 0, 0, 0.22);
  cursor: pointer;
  transition: transform 0.14s ease, border-color 0.18s ease;
}

.slot-card:hover { transform: translateY(-2px); border-color: var(--stroke-bright); }

.slot-when { font-weight: 640; font-size: 1.02rem; }
.slot-count { margin-top: 0.2rem; font-size: 0.9rem; }

/* Colour never carries the meaning on its own — every pill states its meaning
   in words, so the screen survives colour blindness and a greyscale print. */
.pill {
  align-self: flex-start;
  margin-top: 0.55rem;
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.28rem 0.65rem;
  border-radius: 999px;
  font-size: 0.82rem;
  font-weight: 600;
}

.pill .dot { font-size: 0.7rem; line-height: 1; }

.pill-confirmed { color: var(--ok);     background: rgba(52, 211, 153, 0.13); }
.pill-waiting   { color: var(--warn);   background: rgba(251, 191, 36, 0.13); }
.pill-cancelled { color: var(--danger); background: rgba(255, 107, 129, 0.13); }
.pill-open      { color: #c9bcff;       background: rgba(124, 92, 255, 0.20); }
.pill-full      { color: var(--text-dim); background: rgba(255, 255, 255, 0.07); }

.slot-cancelled { opacity: 0.72; }
```

- [ ] **Step 3: Verify in the browser**

Sign in as `bo@example.com` at http://localhost:4280/.

Expected: the current week shows the slot two days out with a **green** `● Confirmed` pill. `Next ›` moves to the week holding the seven-day slot, which shows a violet `Book` pill; the label reads e.g. `Mon 8 – Sun 14 Sep`. Pressing `Next ›` past the last slot shows "No slots this week." Setting **Show** to *My bookings* on a week where Bo has none shows "No slots match these filters." — a different message, which is the point.

Then check the merge rule: sign in as `dev@example.com`, and confirm no console errors and that the grid renders. Finally, open a card and press the browser Back button — you must return to the week you were on, not to the current week.

- [ ] **Step 4: Run the full check**

Run: `cd api && npx vitest run && npx tsc --noEmit`
Expected: unchanged from Task 2 — nothing in this task touches the API.

- [ ] **Step 5: Commit**

```bash
git add web/pages/slots.js web/style.css
git commit -m "feat: weekly slot cards with colour-coded state and filters"
```

---

### Task 7: End-to-end verification and documentation

**Files:**
- Modify: `README.md` (walkthrough steps for the three new screens)
- Modify: `docs/superpowers/decisions-log.md` (decisions taken in this plan)

**Interfaces:**
- Consumes: everything from Tasks 1–6.
- Produces: no code. This task's deliverable is evidence and documentation.

- [ ] **Step 1: Run the whole stack from cold**

Follow the README's own setup instructions from a stopped state — Cosmos emulator, provision, seed, `func start --port 7071`, SWA CLI on 4280. Doing it from cold is the point: it proves the README is still correct after Task 3 changed the seed.

- [ ] **Step 2: Capture the three screens**

With the stack up, capture screenshots of the card view (as `bo@example.com`), the player history screen (as `dev@example.com`, whose record shows the precedence rule) and the admin club history (as `admin@example.com`). Confirm in each:

- the card view's pills are green / amber / violet / dim as Task 6 describes, and every pill carries text;
- Dev's cancelled-slot row reads **Withdrew**, not Slot cancelled;
- the admin table shows six rows for the completed slot and reduces correctly when filtered to one player.

- [ ] **Step 3: Add walkthrough steps to the README**

In the demo walkthrough section, after the existing booking steps, add:

```markdown
9. **See the week view.** The slot list opens on the current week. `Next ›`
   steps forward a week at a time; the pill on each card says where you stand —
   green when you are confirmed, amber with your position when you are waiting,
   violet when the slot is open, and grey when it is full.
10. **See your history.** Click **History**. Sign in as `dev@example.com` for
    the most interesting record: Dev withdrew from the slot six days ago and
    re-booked it, so it appears twice, and Dev's row on the cancelled slot reads
    "Withdrew" rather than "Slot cancelled" — the outcome precedence rule.
11. **See the club's history.** As `admin@example.com`, open **Admin** then
    **Club history**. The default range is the last 30 days, which covers both
    past slots — eight rows. Narrow **From** to ten days ago and the cancelled
    slot's two rows drop out; pick a player to see just their record.
```

- [ ] **Step 4: Record the decisions**

Append to `docs/superpowers/decisions-log.md`, under a new heading:

```markdown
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
```

- [ ] **Step 5: Commit**

```bash
git add README.md docs/superpowers/decisions-log.md
git commit -m "docs: walkthrough and decisions for the card view and history"
```

---

## Self-review

**Spec coverage.** §4.1 player endpoint → Task 2. §4.2 admin endpoint, required range, 366-day cap → Task 2. §4.3 every error message → Task 2 tests. §4.4 query and UTC day bounds → Task 2. §5 `outcomeOf` and precedence → Task 1. §6.1 week navigator, London calendar dates, URL parameter → Task 6. §6.2 card contents and grid → Task 6. §6.3 colours, `--warn`, text on every pill → Task 6. §6.4 both filters and both empty states → Task 6. §7.1 player screen → Task 4. §7.2 admin screen → Task 5. §8 file list → Tasks 1–6. §9 testing, including route registration and browser checks → Tasks 2, 4, 5, 6, 7. §10 out of scope → nothing in this plan adds pagination, export, attendance or a write path.

One gap the spec did not anticipate, added here as Task 3: the seed creates only future slots, so without new seed data all three new screens would render empty and none of them could be verified.

**Type consistency.** `outcomeOf(slot, booking)` is defined in Task 1 and called in Task 2 with the same argument order. `HistoryOutcome`'s five members are spelled identically in Tasks 1, 2 and 4 (`OUTCOME_TEXT`). `parseRange(from, to, fallback)` has one signature across Task 2's tests and implementation. `historyTable(rows, columns)`, `OUTCOME_TEXT`, `day`, `isoDay` and `daysAgo` are exported in Task 4 and imported under those exact names in Task 5. `cardState(slot, booking)` returns `{ key, dot, text }`, and every `key` it can produce — `confirmed`, `waiting`, `cancelled`, `open`, `full` — has a matching `.pill-*` rule in Task 6's CSS.
