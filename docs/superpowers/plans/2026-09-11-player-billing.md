# Player Billing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every player a running account — hours played priced at the club-wide hourly rate in force on each session's date, plus items, minus payments — with admin screens to set rates, add items (to one player or many), record payments and mark sessions free, and a player-facing Account page.

**Architecture:** Session charges are derived on every read by a new pure module, `api/src/domain/billing.ts`, from the slots, the rate periods (one `settings/rates` document) and the account lines (a new `accountLines` container partitioned by `/playerId`). A thin `billingService.ts` does the Cosmos reads and the etag-guarded writes; a new `routes/billing.ts` exposes `/api/manage/rates`, `/api/manage/accounts…` and `/api/me/account`. The web UI gains a shared statement view, a player Account page, an Account tab in the member popup, Hours/Due columns on Members, a *Rates & fees* admin section, and a Free-session control on slots.

**Tech Stack:** Azure Functions v4, TypeScript 5 strict (`noUncheckedIndexedAccess`), ESM with `.js` import suffixes, `@azure/cosmos` 4, Vitest, plain ES-module web UI (no bundler, no framework), Playwright for the browser pass.

**Spec:** `docs/superpowers/specs/2026-09-11-player-billing-design.md`

## Global Constraints

- Money is stored and sent as **whole pence**; screens show pounds with two decimals (`£12.50`, credit as `−£10.00`).
- Only finished (`endsAt < now`) booking entries whose `outcomeOf(slot, entry)` is `PLAYED` are charged. Hours = `(endsAt − startsAt) / 1h`. A session's date is `londonDay(new Date(startsAt))` from `api/src/domain/week.ts`.
- One club-wide rate per period. `from`/`to` are London calendar dates, both inclusive; `to: null` means open-ended. Periods never overlap. All periods live in one document: container `settings`, id `rates`.
- Session billing starts at the earliest period's `from`; with no periods no session is charged and no hours are counted. **Account lines are never bounded** by the billing start.
- Session charges are derived on read and never stored.
- `api/src/domain/**` stays pure: no imports of `../infra`, `../routes`, `../services` or `@azure/` (enforced by `tests/domain/purity.test.ts`).
- Every Cosmos write that could race goes through `withEtagRetry` with `If-Match`.
- Admin routes live under `/api/manage` and use `requireAdmin`; `/api/me/account` uses `requirePlayer` (any status).
- Line rules: `ITEM` — `amountPence` a non-zero whole number, `label` 1–80 characters after trimming, `method` null. `PAYMENT` — `amountPence` a whole number above 0, `method` one of `CASH`, `BANK_TRANSFER`, `CARD`, `OTHER`, `label` null. Both — `note` at most 500 characters, `date` a real `YYYY-MM-DD` date.
- `batchId` matches `/^batch_[A-Za-z0-9-]{8,64}$/`. A bulk item's line id is `${batchId}_${playerId}`; any other line id is `line_${crypto.randomUUID()}`.
- Statements: 25 lines a page; order is date descending, then `SESSION` before `ITEM` before `PAYMENT`, then latest `startsAt`/`createdAt` first, then `slotId`/`id` ascending.
- Run `npm test` and `npx tsc --noEmit` from `api/` before every commit; both must be clean.
- The web app has no test runner. Web tasks are checked with `node --check` on an `.mjs` copy of each changed file and in the browser against the local demo (README "Run the demo locally").
- Commit messages end with: `Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`

---

## File Structure

| File | Responsibility | Task |
|---|---|---|
| `api/src/routes/history.ts` | `parseRange` takes its day cap as a parameter | 1 |
| `api/src/domain/types.ts` | `RatePeriod`, `RatesDoc`, `PaymentMethod`, `AccountLine`, `SlotDoc.free` | 2 |
| `api/src/domain/billing.ts` | pure billing: dates, rate periods, line rules, charges, totals, statements | 2, 3, 4 |
| `api/src/infra/cosmos.ts` | `settings`/`accountLines` containers, `readItem`, `replaceWithEtag` | 5 |
| `api/src/services/billingService.ts` | Cosmos reads and etag-guarded writes for billing | 5 |
| `api/src/routes/billing.ts` | every billing route | 6, 7, 8 |
| `api/src/index.ts` | registers `routes/billing.js` | 6 |
| `api/src/routes/admin-slots.ts`, `api/src/routes/slots.ts` | `free` on create, edit and the roster | 9 |
| `api/src/routes/admin-players.ts` | the account-line delete guard | 10 |
| `web/money.js` | pounds/pence, hours, balance words, batch ids | 11 |
| `web/pages/statement.js` | the statement view both Account screens share | 11 |
| `web/pages/account.js`, `web/app.js`, `web/pages/sign-in.js` | the player Account page and its route | 11 |
| `web/pages/admin-players.js` | Hours/Due columns and the Account tab | 12 |
| `web/pages/admin.js`, `web/pages/admin-rates.js` | the *Rates & fees* section | 13 |
| `web/pages/admin-slots.js` | the Free-session checkbox and toggle | 14 |
| `web/style.css` | money colours, statement notes, the member checklist | 11, 13 |
| `api/scripts/seed.ts`, `README.md`, `docs/superpowers/decisions-log.md` | demo rate, walkthrough, decisions | 15 |

---

### Task 1: `parseRange` takes its cap as a parameter

The statement's date range uses history's parsing rules without the 366-day cap (spec §5).

**Files:**
- Modify: `api/src/routes/history.ts` — `parseRange`
- Test: `api/tests/routes/history.test.ts`

**Interfaces:**
- Produces: `parseRange(from: string | null, to: string | null, fallback: DateRange | null, maxDays: number = MAX_RANGE_DAYS): { range: DateRange } | { error: string }`. Existing callers are unchanged.

- [ ] **Step 1: Write the failing test**

Add as the last test inside `describe('parseRange', …)` in `api/tests/routes/history.test.ts`:

```ts
  it('takes the cap as a parameter, and can lift it altogether', () => {
    expect(parseRange('2020-01-01', '2026-09-05', null, Number.POSITIVE_INFINITY))
      .toEqual({ range: { from: '2020-01-01', to: '2026-09-05' } });
    expect(parseRange('2026-01-01', '2026-01-11', null, 10))
      .toEqual({ error: 'range must not exceed 10 days' });
  });
```

- [ ] **Step 2: Run it and watch it fail**

Run: `cd api && npx vitest run tests/routes/history.test.ts -t "takes the cap"`
Expected: FAIL — the first expectation gets `{ error: 'range must not exceed 366 days' }`.

- [ ] **Step 3: Add the parameter**

In `api/src/routes/history.ts`, change the signature and the cap check of `parseRange`:

```ts
export function parseRange(
  from: string | null,
  to: string | null,
  fallback: DateRange | null,
  maxDays: number = MAX_RANGE_DAYS,
): { range: DateRange } | { error: string } {
```

and replace

```ts
  if (days > MAX_RANGE_DAYS) return { error: `range must not exceed ${MAX_RANGE_DAYS} days` };
```

with

```ts
  if (days > maxDays) return { error: `range must not exceed ${maxDays} days` };
```

- [ ] **Step 4: Run the tests and the type check**

Run: `cd api && npx vitest run tests/routes/history.test.ts && npx tsc --noEmit`
Expected: PASS, and `tsc` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add api/src/routes/history.ts api/tests/routes/history.test.ts
git commit -m "feat: let parseRange take its day cap as a parameter" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 2: Billing types and the rate-period rules

**Files:**
- Modify: `api/src/domain/types.ts`
- Create: `api/src/domain/billing.ts`
- Test: `api/tests/domain/billing-periods.test.ts`

**Interfaces:**
- Produces (types): `RatePeriod`, `RatesDoc`, `PaymentMethod`, `AccountLine`, `SlotDoc.free?: boolean` — exactly as in Step 3.
- Produces (functions, all exported from `api/src/domain/billing.ts`):
  - `isCalendarDate(value: unknown): value is string`
  - `dayLabel(date: string): string` — `'2026-09-01'` → `'1 Sept 2026'`
  - `billingStart(periods: RatePeriod[]): string | null`
  - `periodFor(periods: RatePeriod[], date: string): RatePeriod | null`
  - `interface PeriodInput { id?: string; from?: unknown; to?: unknown; pencePerHour?: unknown; note?: unknown }`
  - `type PeriodsResult = { periods: RatePeriod[] } | { error: string; notFound?: true }`
  - `upsertPeriod(periods: RatePeriod[], input: PeriodInput, newId: string): PeriodsResult`
  - `removePeriod(periods: RatePeriod[], id: string): PeriodsResult`

- [ ] **Step 1: Write the failing tests**

Create `api/tests/domain/billing-periods.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import {
  billingStart, dayLabel, isCalendarDate, periodFor, removePeriod, upsertPeriod,
} from '../../src/domain/billing.js';
import type { RatePeriod } from '../../src/domain/types.js';

const autumn: RatePeriod = { id: 'rate_a', from: '2026-09-01', to: '2026-12-31', pencePerHour: 500, note: '' };
const spring: RatePeriod = { id: 'rate_b', from: '2027-01-01', to: null, pencePerHour: 600, note: '' };

describe('isCalendarDate', () => {
  it('accepts a real date and refuses a well-shaped impossible one', () => {
    expect(isCalendarDate('2026-02-28')).toBe(true);
    expect(isCalendarDate('2026-02-30')).toBe(false);
    expect(isCalendarDate('01/02/2026')).toBe(false);
    expect(isCalendarDate(20260228)).toBe(false);
  });
});

describe('dayLabel', () => {
  it('names a calendar date the way the refusals read', () => {
    expect(dayLabel('2026-09-01')).toBe('1 Sept 2026');
  });
});

describe('billingStart and periodFor', () => {
  it('starts billing at the earliest from, whatever the stored order', () => {
    expect(billingStart([spring, autumn])).toBe('2026-09-01');
    expect(billingStart([])).toBeNull();
  });

  it('finds the period containing a date, both ends inclusive, open-ended to the future', () => {
    expect(periodFor([autumn, spring], '2026-09-01')).toBe(autumn);
    expect(periodFor([autumn, spring], '2026-12-31')).toBe(autumn);
    expect(periodFor([autumn, spring], '2031-06-01')).toBe(spring);
    expect(periodFor([autumn], '2026-08-31')).toBeNull();
  });
});

describe('upsertPeriod', () => {
  const input = { from: '2027-01-01', to: null, pencePerHour: 600, note: 'Spring' };

  it('adds a period with the id it is given, keeping the list oldest first', () => {
    const result = upsertPeriod([autumn], input, 'rate_new');
    expect(result).toEqual({ periods: [autumn, { id: 'rate_new', ...input }] });
  });

  it('accepts a period that starts the day after another ends', () => {
    expect(upsertPeriod([autumn], input, 'rate_new')).toHaveProperty('periods');
  });

  it('refuses an overlap and names the period it clashes with', () => {
    expect(upsertPeriod([autumn], { ...input, from: '2026-12-31' }, 'rate_new'))
      .toEqual({ error: 'that period overlaps 1 Sept 2026 – 31 Dec 2026' });
  });

  it('tells the admin to end an open-ended period before starting a later one', () => {
    expect(upsertPeriod([spring], { from: '2027-06-01', to: null, pencePerHour: 700 }, 'rate_new'))
      .toEqual({ error: 'set an end date on the period from 1 Jan 2027 first' });
  });

  it('checks an edited period against the others, never against its own old dates', () => {
    const result = upsertPeriod([autumn, spring], { id: 'rate_a', from: '2026-10-01', to: '2026-12-31', pencePerHour: 550 }, 'unused');
    expect(result).toEqual({
      periods: [{ id: 'rate_a', from: '2026-10-01', to: '2026-12-31', pencePerHour: 550, note: '' }, spring],
    });
  });

  it('treats an empty to as open-ended', () => {
    expect(upsertPeriod([], { from: '2026-09-01', to: '', pencePerHour: 500 }, 'rate_new'))
      .toEqual({ periods: [{ id: 'rate_new', from: '2026-09-01', to: null, pencePerHour: 500, note: '' }] });
  });

  it.each([
    [{ from: '2026-02-30', to: null, pencePerHour: 500 }, 'from must be a YYYY-MM-DD date'],
    [{ from: '2026-09-01', to: 'soon', pencePerHour: 500 }, 'to must be a YYYY-MM-DD date, or empty for no end'],
    [{ from: '2026-09-01', to: '2026-08-31', pencePerHour: 500 }, 'to must not be before from'],
    [{ from: '2026-09-01', to: null, pencePerHour: -1 }, 'the rate must be a whole number of pence, zero or more'],
    [{ from: '2026-09-01', to: null, pencePerHour: 5.5 }, 'the rate must be a whole number of pence, zero or more'],
    [{ from: '2026-09-01', to: null, pencePerHour: 500, note: 'x'.repeat(501) }, 'a note must be at most 500 characters'],
  ])('refuses %o', (bad, error) => {
    expect(upsertPeriod([], bad, 'rate_new')).toEqual({ error });
  });

  it('reports an unknown id as not found rather than adding it', () => {
    expect(upsertPeriod([autumn], { id: 'rate_gone', ...input }, 'unused'))
      .toEqual({ error: 'rate period not found', notFound: true });
  });
});

describe('removePeriod', () => {
  it('removes the period with that id and nothing else', () => {
    expect(removePeriod([autumn, spring], 'rate_a')).toEqual({ periods: [spring] });
  });

  it('reports an unknown id as not found', () => {
    expect(removePeriod([autumn], 'rate_gone')).toEqual({ error: 'rate period not found', notFound: true });
  });
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd api && npx vitest run tests/domain/billing-periods.test.ts`
Expected: FAIL — `Failed to load url ../../src/domain/billing.js` (the module does not exist yet).

- [ ] **Step 3: Add the types**

In `api/src/domain/types.ts`, add to `SlotDoc`, after `bookings: BookingEntry[];`:

```ts
  /**
   * An admin marked this session free: everyone who played it is charged £0
   * for it, and their hours still count. Optional because slots written before
   * billing carry no such field, and absent means charged.
   */
  free?: boolean;
```

and append at the end of the file:

```ts
/** One club-wide hourly rate for a stretch of London calendar dates. */
export interface RatePeriod {
  id: string;
  /** YYYY-MM-DD, inclusive. */
  from: string;
  /** YYYY-MM-DD, inclusive; null means until further notice. */
  to: string | null;
  pencePerHour: number;
  note: string;
}

/** The single `settings` document holding every rate period (id `rates`). */
export interface RatesDoc {
  id: 'rates';
  periods: RatePeriod[];
  updatedBy: string | null;
  updatedAt: string | null;
  _etag?: string;
}

export type PaymentMethod = 'CASH' | 'BANK_TRANSFER' | 'CARD' | 'OTHER';

/** A charge, a credit (a negative ITEM) or a payment on one player's account. */
export interface AccountLine {
  id: string;
  playerId: string;
  kind: 'ITEM' | 'PAYMENT';
  /** YYYY-MM-DD: when the charge applies, or when the money was received. */
  date: string;
  amountPence: number;
  label: string | null;
  method: PaymentMethod | null;
  note: string;
  batchId: string | null;
  createdBy: string;
  createdAt: string;
  updatedBy: string | null;
  updatedAt: string | null;
  _etag?: string;
}
```

- [ ] **Step 4: Write the rate-period half of `billing.ts`**

Create `api/src/domain/billing.ts`:

```ts
import type { RatePeriod } from './types.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FAR_FUTURE = '9999-12-31';

/**
 * A real YYYY-MM-DD calendar date. Date.parse rolls a well-shaped impossible
 * date such as 2026-02-30 into March rather than rejecting it, so the parsed
 * value is turned back into a date and compared with the input.
 */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00.000Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === value;
}

const LABEL = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric',
});

/** '2026-09-01' → '1 Sept 2026'. A calendar date has no time zone, so UTC is exact. */
export function dayLabel(date: string): string {
  return LABEL.format(new Date(`${date}T00:00:00.000Z`));
}

/** The earliest period's `from`: nothing earlier is billable. */
export function billingStart(periods: RatePeriod[]): string | null {
  let earliest: string | null = null;
  for (const p of periods) if (earliest === null || p.from < earliest) earliest = p.from;
  return earliest;
}

/** The period whose dates contain `date`, both ends inclusive. */
export function periodFor(periods: RatePeriod[], date: string): RatePeriod | null {
  return periods.find((p) => p.from <= date && date <= (p.to ?? FAR_FUTURE)) ?? null;
}

function overlaps(a: RatePeriod, b: RatePeriod): boolean {
  return a.from <= (b.to ?? FAR_FUTURE) && b.from <= (a.to ?? FAR_FUTURE);
}

export interface PeriodInput {
  id?: string;
  from?: unknown;
  to?: unknown;
  pencePerHour?: unknown;
  note?: unknown;
}

export type PeriodsResult = { periods: RatePeriod[] } | { error: string; notFound?: true };

/**
 * Add a period, or replace the one with `input.id`, and return the new list —
 * or say why not. The edited period is checked against every *other* period,
 * so moving its own dates never counts as a clash with itself.
 */
export function upsertPeriod(periods: RatePeriod[], input: PeriodInput, newId: string): PeriodsResult {
  const from = input.from;
  if (!isCalendarDate(from)) return { error: 'from must be a YYYY-MM-DD date' };

  let to: string | null = null;
  if (input.to !== undefined && input.to !== null && input.to !== '') {
    if (!isCalendarDate(input.to)) return { error: 'to must be a YYYY-MM-DD date, or empty for no end' };
    to = input.to;
  }
  if (to !== null && to < from) return { error: 'to must not be before from' };

  const rate = input.pencePerHour;
  if (typeof rate !== 'number' || !Number.isSafeInteger(rate) || rate < 0) {
    return { error: 'the rate must be a whole number of pence, zero or more' };
  }

  const note = input.note ?? '';
  if (typeof note !== 'string' || note.length > 500) return { error: 'a note must be at most 500 characters' };

  if (input.id !== undefined && !periods.some((p) => p.id === input.id)) {
    return { error: 'rate period not found', notFound: true };
  }

  const next: RatePeriod = { id: input.id ?? newId, from, to, pencePerHour: rate, note };
  const others = periods.filter((p) => p.id !== next.id);
  const clash = others.find((p) => overlaps(p, next));
  if (clash) {
    // An open-ended period swallows every later date, so the useful answer is
    // what to do about it rather than the bare fact of the overlap.
    return {
      error: clash.to === null && clash.from < next.from
        ? `set an end date on the period from ${dayLabel(clash.from)} first`
        : `that period overlaps ${dayLabel(clash.from)} – ${clash.to === null ? 'onwards' : dayLabel(clash.to)}`,
    };
  }

  return { periods: [...others, next].sort((a, b) => a.from.localeCompare(b.from)) };
}

export function removePeriod(periods: RatePeriod[], id: string): PeriodsResult {
  if (!periods.some((p) => p.id === id)) return { error: 'rate period not found', notFound: true };
  return { periods: periods.filter((p) => p.id !== id) };
}
```

- [ ] **Step 5: Run the tests, the purity test and the type check**

Run: `cd api && npx vitest run tests/domain/billing-periods.test.ts tests/domain/purity.test.ts && npx tsc --noEmit`
Expected: PASS, and `tsc` prints nothing.

- [ ] **Step 6: Commit**

```bash
git add api/src/domain/types.ts api/src/domain/billing.ts api/tests/domain/billing-periods.test.ts
git commit -m "feat: billing types and the rate-period rules" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 3: Session charges, totals and statements

**Files:**
- Modify: `api/src/domain/billing.ts`
- Test: `api/tests/domain/billing-charges.test.ts`

**Interfaces:**
- Consumes: `billingStart`, `periodFor` (Task 2); `londonDay(at: Date): string` from `./week.js`; `outcomeOf(slot, booking)` from `./history.js`; `AccountLine`, `PaymentMethod`, `RatePeriod`, `SlotDoc` from `./types.js`.
- Produces (exported from `api/src/domain/billing.ts`):
  - `type Pricing = 'RATE' | 'FREE' | 'NO_RATE'`
  - `interface SessionCharge { playerId; slotId; date; startsAt; venueName; hours: number; pricing: Pricing; pencePerHour: number | null; amountPence: number }`
  - `interface Totals { hours; sessionPence; itemPence; paymentPence; balancePence; noRateSessions }` (all `number`)
  - `interface RangeTotals { from: string; to: string; hours; sessionPence; itemPence; paymentPence }`
  - `type StatementLine` — `SESSION` | `ITEM` | `PAYMENT` shapes exactly as in Step 3
  - `sessionCharges(slots: SlotDoc[], periods: RatePeriod[], now: Date): SessionCharge[]`
  - `totalsFor(charges: SessionCharge[], lines: AccountLine[]): Totals`
  - `summaries(playerIds: string[], charges: SessionCharge[], lines: AccountLine[]): Array<{ playerId: string } & Totals>`
  - `compareLines(a: StatementLine, b: StatementLine): number`
  - `statement(charges: SessionCharge[], lines: AccountLine[], range: { from: string; to: string } | null): { totals: Totals; range: RangeTotals | null; lines: StatementLine[] }`

- [ ] **Step 1: Write the failing tests**

Create `api/tests/domain/billing-charges.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { sessionCharges, statement, summaries, totalsFor } from '../../src/domain/billing.js';
import type { AccountLine, BookingEntry, RatePeriod, SlotDoc } from '../../src/domain/types.js';

const NOW = new Date('2026-11-01T12:00:00.000Z');
const AUTUMN: RatePeriod = { id: 'rate_a', from: '2026-09-01', to: '2026-10-24', pencePerHour: 500, note: '' };
const WINTER: RatePeriod = { id: 'rate_w', from: '2026-10-25', to: null, pencePerHour: 700, note: '' };

function booking(playerId: string, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId, bookedAt: '2026-08-01T10:00:00.000Z', status: 'CONFIRMED',
    court: 1, pinned: false, withdrawnAt: null, removedBy: null, ...over,
  };
}

function slot(id: string, startsAt: string, endsAt: string, bookings: BookingEntry[], over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id, venueId: 'v', venueName: 'Hall', startsAt, endsAt,
    courtCount: 1, maxPerCourt: 5, minPerCourt: 4,
    status: 'COMPLETED', allocatedAt: null, courtsReleased: 0, bookings, ...over,
  };
}

function line(over: Partial<AccountLine>): AccountLine {
  return {
    id: 'line_1', playerId: 'bo', kind: 'ITEM', date: '2026-09-10', amountPence: 1500,
    label: 'T-shirt', method: null, note: '', batchId: null,
    createdBy: 'admin', createdAt: '2026-09-10T10:00:00.000Z', updatedBy: null, updatedAt: null, ...over,
  };
}

const TWO_HOURS_SEPT_10 = ['2026-09-10T17:00:00.000Z', '2026-09-10T19:00:00.000Z'] as const;

describe('sessionCharges', () => {
  it('charges only players who Played a finished slot', () => {
    const s = slot('s1', ...TWO_HOURS_SEPT_10, [
      booking('bo'),
      booking('cy', { status: 'WITHDRAWN', withdrawnAt: '2026-09-09T10:00:00.000Z' }),
      booking('di', { status: 'REMOVED', removedBy: 'admin' }),
      booking('ed', { status: 'WAITLISTED', court: null }),
    ]);
    expect(sessionCharges([s], [AUTUMN], NOW).map((c) => c.playerId)).toEqual(['bo']);
  });

  it('charges nothing for a cancelled slot or one that has not finished', () => {
    const cancelled = slot('s1', ...TWO_HOURS_SEPT_10, [booking('bo')], { status: 'CANCELLED' });
    const upcoming = slot('s2', '2026-11-01T17:00:00.000Z', '2026-11-01T19:00:00.000Z', [booking('bo')], { status: 'OPEN' });
    expect(sessionCharges([cancelled, upcoming], [AUTUMN, WINTER], NOW)).toEqual([]);
  });

  it('prices the slot length at the rate in force that day', () => {
    const s = slot('s1', '2026-09-10T17:00:00.000Z', '2026-09-10T18:30:00.000Z', [booking('bo')]);
    expect(sessionCharges([s], [AUTUMN], NOW)).toEqual([{
      playerId: 'bo', slotId: 's1', date: '2026-09-10', startsAt: '2026-09-10T17:00:00.000Z',
      venueName: 'Hall', hours: 1.5, pricing: 'RATE', pencePerHour: 500, amountPence: 750,
    }]);
  });

  it('finds the rate by London date, in the first hour of a period on the clock-change weekend', () => {
    // 00:30 BST on Sunday 25 October is 23:30 UTC on the 24th: the London date
    // is the 25th, which is WINTER's first day.
    const s = slot('s1', '2026-10-24T23:30:00.000Z', '2026-10-25T01:30:00.000Z', [booking('bo')]);
    expect(sessionCharges([s], [AUTUMN, WINTER], NOW)[0]).toMatchObject({
      date: '2026-10-25', pencePerHour: 700, amountPence: 1400,
    });
  });

  it('flags a session no period covers, and charges it nothing', () => {
    const s = slot('s1', '2026-10-30T17:00:00.000Z', '2026-10-30T19:00:00.000Z', [booking('bo')]);
    expect(sessionCharges([s], [AUTUMN], NOW)[0]).toMatchObject({
      pricing: 'NO_RATE', pencePerHour: null, amountPence: 0, hours: 2,
    });
  });

  it('charges a free session nothing, and still counts its hours', () => {
    const s = slot('s1', ...TWO_HOURS_SEPT_10, [booking('bo')], { free: true });
    expect(sessionCharges([s], [AUTUMN], NOW)[0]).toMatchObject({
      pricing: 'FREE', pencePerHour: null, amountPence: 0, hours: 2,
    });
  });

  it('rounds each session to the nearest penny', () => {
    // 100 minutes at £5/hour is 833.33p.
    const s = slot('s1', '2026-09-10T17:00:00.000Z', '2026-09-10T18:40:00.000Z', [booking('bo')]);
    expect(sessionCharges([s], [AUTUMN], NOW)[0]?.amountPence).toBe(833);
  });

  it('reads nothing before the billing start, and nothing at all with no periods', () => {
    const early = slot('s1', '2026-08-20T17:00:00.000Z', '2026-08-20T19:00:00.000Z', [booking('bo')]);
    expect(sessionCharges([early], [AUTUMN], NOW)).toEqual([]);
    expect(sessionCharges([slot('s2', ...TWO_HOURS_SEPT_10, [booking('bo')])], [], NOW)).toEqual([]);
  });
});

describe('totalsFor and summaries', () => {
  const charged = slot('s1', ...TWO_HOURS_SEPT_10, [booking('bo')]);
  const unpriced = slot('s2', '2026-10-30T17:00:00.000Z', '2026-10-30T19:00:00.000Z', [booking('bo')]);
  const charges = sessionCharges([charged, unpriced], [AUTUMN], NOW);
  const lines = [
    // Dated before the billing start, and still counted: lines are never bounded.
    line({ id: 'l1', date: '2026-01-05', amountPence: 1500 }),
    line({ id: 'l2', amountPence: -500, label: 'Discount' }),
    line({ id: 'l3', kind: 'PAYMENT', amountPence: 1200, label: null, method: 'CASH' }),
  ];

  it('adds sessions and items, and takes payments off', () => {
    expect(totalsFor(charges, lines)).toEqual({
      hours: 4, sessionPence: 1000, itemPence: 1000, paymentPence: 1200,
      balancePence: 800, noRateSessions: 1,
    });
  });

  it('gives every player a row, zeros included', () => {
    expect(summaries(['bo', 'cy'], charges, lines)).toEqual([
      { playerId: 'bo', hours: 4, sessionPence: 1000, itemPence: 1000, paymentPence: 1200, balancePence: 800, noRateSessions: 1 },
      { playerId: 'cy', hours: 0, sessionPence: 0, itemPence: 0, paymentPence: 0, balancePence: 0, noRateSessions: 0 },
    ]);
  });
});

describe('statement', () => {
  const charges = sessionCharges([
    slot('s1', ...TWO_HOURS_SEPT_10, [booking('bo')]),
    slot('s2', '2026-09-20T17:00:00.000Z', '2026-09-20T19:00:00.000Z', [booking('bo')]),
  ], [AUTUMN], NOW);
  const lines = [
    line({ id: 'pay', kind: 'PAYMENT', label: null, method: 'CARD', amountPence: 1000, createdAt: '2026-09-10T20:00:00.000Z' }),
    line({ id: 'early', createdAt: '2026-09-10T08:00:00.000Z' }),
    line({ id: 'late', createdAt: '2026-09-10T09:00:00.000Z' }),
    line({ id: 'kit', date: '2026-09-25', amountPence: 2000, label: 'Kit' }),
  ];

  it('orders newest date first; on one date sessions, then items (latest first), then payments', () => {
    const order = statement(charges, lines, null).lines
      .map((l) => (l.type === 'SESSION' ? `session ${l.slotId}` : l.id));
    expect(order).toEqual(['kit', 'session s2', 'session s1', 'late', 'early', 'pay']);
  });

  it('narrows lines and subtotals to a range, and keeps the totals whole', () => {
    const result = statement(charges, lines, { from: '2026-09-15', to: '2026-09-30' });
    expect(result.lines.map((l) => (l.type === 'SESSION' ? l.slotId : l.id))).toEqual(['kit', 's2']);
    expect(result.range).toEqual({
      from: '2026-09-15', to: '2026-09-30', hours: 2, sessionPence: 1000, itemPence: 2000, paymentPence: 0,
    });
    expect(result.totals.balancePence).toBe(2000 + 3000 + 2000 - 1000);
  });

  it('shapes an item and a payment line without their account-only fields', () => {
    const [kit] = statement([], [lines[3]!], null).lines;
    expect(kit).toEqual({
      type: 'ITEM', id: 'kit', date: '2026-09-25', label: 'Kit', amountPence: 2000, note: '',
      createdBy: 'admin', createdAt: '2026-09-10T10:00:00.000Z', updatedBy: null, updatedAt: null,
    });
    const [pay] = statement([], [lines[0]!], null).lines;
    expect(pay).toMatchObject({ type: 'PAYMENT', id: 'pay', method: 'CARD', amountPence: 1000 });
    expect(pay).not.toHaveProperty('label');
  });
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd api && npx vitest run tests/domain/billing-charges.test.ts`
Expected: FAIL — `sessionCharges is not a function` (and the same for the other imports).

- [ ] **Step 3: Implement**

In `api/src/domain/billing.ts`, replace the first line

```ts
import type { RatePeriod } from './types.js';
```

with

```ts
import { londonDay } from './week.js';
import { outcomeOf } from './history.js';
import type { AccountLine, PaymentMethod, RatePeriod, SlotDoc } from './types.js';
```

and append to the end of the file:

```ts
// ---------- session charges ----------

export type Pricing = 'RATE' | 'FREE' | 'NO_RATE';

export interface SessionCharge {
  playerId: string;
  slotId: string;
  date: string;
  startsAt: string;
  venueName: string;
  hours: number;
  pricing: Pricing;
  pencePerHour: number | null;
  amountPence: number;
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * Every Played entry on a finished slot since the billing start, priced at the
 * rate in force on the session's London date. Derived, never stored (spec B3):
 * anything that changes history changes these, which is the point.
 */
export function sessionCharges(slots: SlotDoc[], periods: RatePeriod[], now: Date): SessionCharge[] {
  const start = billingStart(periods);
  if (start === null) return [];

  const charges: SessionCharge[] = [];
  for (const slot of slots) {
    if (Date.parse(slot.endsAt) >= now.getTime()) continue;
    const date = londonDay(new Date(slot.startsAt));
    if (date < start) continue;

    const hours = (Date.parse(slot.endsAt) - Date.parse(slot.startsAt)) / HOUR_MS;
    const period = periodFor(periods, date);
    const rate = slot.free === true || period === null ? null : period.pencePerHour;
    const pricing: Pricing = slot.free === true ? 'FREE' : rate === null ? 'NO_RATE' : 'RATE';

    for (const entry of slot.bookings) {
      if (outcomeOf(slot, entry) !== 'PLAYED') continue;
      charges.push({
        playerId: entry.playerId,
        slotId: slot.id,
        date,
        startsAt: slot.startsAt,
        venueName: slot.venueName,
        hours,
        pricing,
        pencePerHour: rate,
        // Each session rounds on its own, so a statement's rows add up to its totals.
        amountPence: rate === null ? 0 : Math.round(hours * rate),
      });
    }
  }
  return charges;
}

// ---------- totals ----------

export interface Totals {
  hours: number;
  sessionPence: number;
  itemPence: number;
  paymentPence: number;
  balancePence: number;
  noRateSessions: number;
}

/** Account lines are never bounded by the billing start: every one counts. */
export function totalsFor(charges: SessionCharge[], lines: AccountLine[]): Totals {
  let hours = 0;
  let sessionPence = 0;
  let noRateSessions = 0;
  let itemPence = 0;
  let paymentPence = 0;
  for (const c of charges) {
    hours += c.hours;
    sessionPence += c.amountPence;
    if (c.pricing === 'NO_RATE') noRateSessions += 1;
  }
  for (const l of lines) {
    if (l.kind === 'ITEM') itemPence += l.amountPence;
    else paymentPence += l.amountPence;
  }
  return {
    hours, sessionPence, itemPence, paymentPence,
    balancePence: sessionPence + itemPence - paymentPence,
    noRateSessions,
  };
}

/** One row per player id given, in that order, zeros for a player with nothing. */
export function summaries(
  playerIds: string[],
  charges: SessionCharge[],
  lines: AccountLine[],
): Array<{ playerId: string } & Totals> {
  const chargesBy = new Map<string, SessionCharge[]>();
  for (const c of charges) chargesBy.set(c.playerId, [...(chargesBy.get(c.playerId) ?? []), c]);
  const linesBy = new Map<string, AccountLine[]>();
  for (const l of lines) linesBy.set(l.playerId, [...(linesBy.get(l.playerId) ?? []), l]);
  return playerIds.map((playerId) => ({
    playerId,
    ...totalsFor(chargesBy.get(playerId) ?? [], linesBy.get(playerId) ?? []),
  }));
}

// ---------- statements ----------

export type StatementLine =
  | {
    type: 'SESSION'; date: string; slotId: string; startsAt: string; venueName: string;
    hours: number; pricing: Pricing; pencePerHour: number | null; amountPence: number;
  }
  | {
    type: 'ITEM'; id: string; date: string; label: string | null; amountPence: number; note: string;
    createdBy: string; createdAt: string; updatedBy: string | null; updatedAt: string | null;
  }
  | {
    type: 'PAYMENT'; id: string; date: string; method: PaymentMethod | null; amountPence: number; note: string;
    createdBy: string; createdAt: string; updatedBy: string | null; updatedAt: string | null;
  };

export interface RangeTotals {
  from: string;
  to: string;
  hours: number;
  sessionPence: number;
  itemPence: number;
  paymentPence: number;
}

const TYPE_ORDER = { SESSION: 0, ITEM: 1, PAYMENT: 2 } as const;

/**
 * A total order — newest date first; on one date sessions, then items, then
 * payments; then the latest start or creation first; then the id — so no line
 * moves between pages when a statement is read again.
 */
export function compareLines(a: StatementLine, b: StatementLine): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  if (a.type !== b.type) return TYPE_ORDER[a.type] - TYPE_ORDER[b.type];
  const aAt = a.type === 'SESSION' ? a.startsAt : a.createdAt;
  const bAt = b.type === 'SESSION' ? b.startsAt : b.createdAt;
  if (aAt !== bAt) return aAt < bAt ? 1 : -1;
  const aKey = a.type === 'SESSION' ? a.slotId : a.id;
  const bKey = b.type === 'SESSION' ? b.slotId : b.id;
  return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
}

function sessionLine(c: SessionCharge): StatementLine {
  return {
    type: 'SESSION', date: c.date, slotId: c.slotId, startsAt: c.startsAt, venueName: c.venueName,
    hours: c.hours, pricing: c.pricing, pencePerHour: c.pencePerHour, amountPence: c.amountPence,
  };
}

function accountLine(l: AccountLine): StatementLine {
  const common = {
    id: l.id, date: l.date, amountPence: l.amountPence, note: l.note,
    createdBy: l.createdBy, createdAt: l.createdAt, updatedBy: l.updatedBy, updatedAt: l.updatedAt,
  };
  return l.kind === 'ITEM'
    ? { type: 'ITEM', label: l.label, ...common }
    : { type: 'PAYMENT', method: l.method, ...common };
}

/**
 * One player's statement: totals over everything, and — when a range is given —
 * only the lines dated inside it, with subtotals for the range alone. The
 * balance never changes with the range (spec B1).
 */
export function statement(
  charges: SessionCharge[],
  lines: AccountLine[],
  range: { from: string; to: string } | null,
): { totals: Totals; range: RangeTotals | null; lines: StatementLine[] } {
  const inRange = (date: string): boolean => range === null || (range.from <= date && date <= range.to);
  const shownCharges = charges.filter((c) => inRange(c.date));
  const shownLines = lines.filter((l) => inRange(l.date));

  let rangeTotals: RangeTotals | null = null;
  if (range !== null) {
    const t = totalsFor(shownCharges, shownLines);
    rangeTotals = {
      from: range.from, to: range.to, hours: t.hours,
      sessionPence: t.sessionPence, itemPence: t.itemPence, paymentPence: t.paymentPence,
    };
  }

  return {
    totals: totalsFor(charges, lines),
    range: rangeTotals,
    lines: [...shownCharges.map(sessionLine), ...shownLines.map(accountLine)].sort(compareLines),
  };
}
```

- [ ] **Step 4: Run the tests, the purity test and the type check**

Run: `cd api && npx vitest run tests/domain/billing-charges.test.ts tests/domain/purity.test.ts && npx tsc --noEmit`
Expected: PASS, and `tsc` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add api/src/domain/billing.ts api/tests/domain/billing-charges.test.ts
git commit -m "feat: derive session charges, totals and statements from the slots" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 4: Account-line rules

**Files:**
- Modify: `api/src/domain/billing.ts`
- Test: `api/tests/domain/billing-lines.test.ts`

**Interfaces:**
- Consumes: `isCalendarDate` (Task 2).
- Produces (exported from `api/src/domain/billing.ts`):
  - `PAYMENT_METHODS: readonly PaymentMethod[]` — `['CASH', 'BANK_TRANSFER', 'CARD', 'OTHER']`
  - `BATCH_ID: RegExp` — `/^batch_[A-Za-z0-9-]{8,64}$/`
  - `interface LineFields { kind?: unknown; date?: unknown; amountPence?: unknown; label?: unknown; method?: unknown; note?: unknown }`
  - `lineError(fields: LineFields): string | null`

- [ ] **Step 1: Write the failing tests**

Create `api/tests/domain/billing-lines.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { BATCH_ID, lineError } from '../../src/domain/billing.js';

const item = { kind: 'ITEM', date: '2026-09-11', amountPence: 1500, label: 'Club t-shirt', method: null, note: '' };
const payment = { kind: 'PAYMENT', date: '2026-09-11', amountPence: 2000, label: null, method: 'BANK_TRANSFER', note: '' };

describe('lineError', () => {
  it('accepts a charge, a credit and a payment', () => {
    expect(lineError(item)).toBeNull();
    expect(lineError({ ...item, amountPence: -1000, label: 'Discount' })).toBeNull();
    expect(lineError(payment)).toBeNull();
    expect(lineError({ ...payment, note: undefined })).toBeNull();
  });

  it.each([
    [{ ...item, kind: 'REFUND' }, 'kind must be ITEM or PAYMENT'],
    [{ ...item, date: '2026-02-30' }, 'date must be a YYYY-MM-DD date'],
    [{ ...item, amountPence: 12.5 }, 'amountPence must be a whole number of pence'],
    [{ ...item, amountPence: '1500' }, 'amountPence must be a whole number of pence'],
    [{ ...item, amountPence: 0 }, 'an item needs an amount that is not zero'],
    [{ ...item, label: '   ' }, 'an item needs a label'],
    [{ ...item, label: 'x'.repeat(81) }, 'a label must be at most 80 characters'],
    [{ ...item, method: 'CASH' }, 'an item has no payment method'],
    [{ ...payment, amountPence: 0 }, 'a payment must be more than zero'],
    [{ ...payment, amountPence: -100 }, 'a payment must be more than zero'],
    [{ ...payment, method: 'CHEQUE' }, 'method must be one of CASH, BANK_TRANSFER, CARD, OTHER'],
    [{ ...payment, label: 'Thanks' }, 'a payment has no label'],
    [{ ...item, note: 'x'.repeat(501) }, 'a note must be at most 500 characters'],
  ])('refuses %o', (bad, error) => {
    expect(lineError(bad)).toBe(error);
  });
});

describe('BATCH_ID', () => {
  it('admits the id the screen makes, and nothing that could break a document id', () => {
    expect(BATCH_ID.test(`batch_${'3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b'}`)).toBe(true);
    expect(BATCH_ID.test('batch_short')).toBe(false);
    expect(BATCH_ID.test('batch_abc/def/ghi')).toBe(false);
    expect(BATCH_ID.test('nobatch_12345678')).toBe(false);
  });
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd api && npx vitest run tests/domain/billing-lines.test.ts`
Expected: FAIL — `lineError is not a function`.

- [ ] **Step 3: Implement**

Append to `api/src/domain/billing.ts`:

```ts
// ---------- account-line rules ----------

export const PAYMENT_METHODS: readonly PaymentMethod[] = ['CASH', 'BANK_TRANSFER', 'CARD', 'OTHER'];

/**
 * A bulk item's line id is `${batchId}_${playerId}`, so the batch id is part of
 * a Cosmos document id and must not carry `/`, `\`, `?` or `#`.
 */
export const BATCH_ID = /^batch_[A-Za-z0-9-]{8,64}$/;

export interface LineFields {
  kind?: unknown;
  date?: unknown;
  amountPence?: unknown;
  label?: unknown;
  method?: unknown;
  note?: unknown;
}

/** Why these fields cannot make an account line, or null if they can (spec §3.2). */
export function lineError(fields: LineFields): string | null {
  const { kind, date, amountPence: amount, label, method, note } = fields;
  if (kind !== 'ITEM' && kind !== 'PAYMENT') return 'kind must be ITEM or PAYMENT';
  if (!isCalendarDate(date)) return 'date must be a YYYY-MM-DD date';
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) {
    return 'amountPence must be a whole number of pence';
  }

  if (kind === 'ITEM') {
    if (amount === 0) return 'an item needs an amount that is not zero';
    if (typeof label !== 'string' || label.trim() === '') return 'an item needs a label';
    if (label.trim().length > 80) return 'a label must be at most 80 characters';
    if (method !== undefined && method !== null) return 'an item has no payment method';
  } else {
    if (amount <= 0) return 'a payment must be more than zero';
    if (!PAYMENT_METHODS.includes(method as PaymentMethod)) {
      return `method must be one of ${PAYMENT_METHODS.join(', ')}`;
    }
    if (label !== undefined && label !== null) return 'a payment has no label';
  }

  if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 500)) {
    return 'a note must be at most 500 characters';
  }
  return null;
}
```

- [ ] **Step 4: Run the tests and the type check**

Run: `cd api && npx vitest run tests/domain/billing-lines.test.ts && npx tsc --noEmit`
Expected: PASS, and `tsc` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add api/src/domain/billing.ts api/tests/domain/billing-lines.test.ts
git commit -m "feat: the rules an account line must follow" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 5: Storage — containers, a generic guarded write, and the billing service

**Files:**
- Modify: `api/src/infra/cosmos.ts`
- Create: `api/src/services/billingService.ts`
- Test: `api/tests/infra/cosmos.test.ts`, `api/tests/services/billingService.test.ts`

**Interfaces:**
- Consumes: `withEtagRetry`, `ConflictExhausted` (existing, `infra/cosmos.ts`); `londonMidnight(day: string): Date` from `domain/week.ts`; `PeriodsResult` (Task 2); `AccountLine`, `RatePeriod`, `RatesDoc`, `SlotDoc` (Task 2).
- Produces:
  - `infra/cosmos.ts`: `containers.settings`, `containers.accountLines`; `readItem<T>(container: Container, id: string, partitionKey: string): Promise<T | null>`; `replaceWithEtag<T extends { id: string }>(container: Container, doc: T, partitionKey: string, etag: string): Promise<void>`.
  - `services/billingService.ts`: `loadPeriods(): Promise<RatePeriod[]>`; `changePeriods(change: (periods: RatePeriod[]) => PeriodsResult, adminId: string, now?: Date): Promise<PeriodsResult>`; `loadBillableSlots(start: string, now: Date, playerId?: string): Promise<SlotDoc[]>`; `loadLines(playerId?: string): Promise<AccountLine[]>`; `hasAccountLines(playerId: string): Promise<boolean>`.

- [ ] **Step 1: Write the failing infra tests**

In `api/tests/infra/cosmos.test.ts`, change the import line to

```ts
import { withEtagRetry, ConflictExhausted, readItem, replaceWithEtag } from '../../src/infra/cosmos.js';
import type { Container } from '@azure/cosmos';
```

and append:

```ts
describe('readItem', () => {
  const containerReading = (read: () => Promise<unknown>) =>
    ({ item: vi.fn().mockReturnValue({ read }) }) as unknown as Container;

  it('returns the document, or null when there is none', async () => {
    expect(await readItem(containerReading(async () => ({ resource: { id: 'a' } })), 'a', 'a')).toEqual({ id: 'a' });
    expect(await readItem(containerReading(async () => ({ resource: undefined })), 'a', 'a')).toBeNull();
    expect(await readItem(containerReading(async () => { throw { code: 404 }; }), 'a', 'a')).toBeNull();
  });

  it('rethrows anything other than a 404', async () => {
    await expect(readItem(containerReading(async () => { throw { code: 503 }; }), 'a', 'a'))
      .rejects.toEqual({ code: 503 });
  });
});

describe('replaceWithEtag', () => {
  it('replaces the item in its partition under If-Match on the etag it was given', async () => {
    const replace = vi.fn().mockResolvedValue({});
    const item = vi.fn().mockReturnValue({ replace });
    const doc = { id: 'l1', playerId: 'bo' };

    await replaceWithEtag({ item } as unknown as Container, doc, 'bo', 'etag-7');

    expect(item).toHaveBeenCalledWith('l1', 'bo');
    expect(replace).toHaveBeenCalledWith(doc, { accessCondition: { type: 'IfMatch', condition: 'etag-7' } });
  });
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd api && npx vitest run tests/infra/cosmos.test.ts`
Expected: FAIL — `readItem is not a function`.

- [ ] **Step 3: Implement the infra additions**

In `api/src/infra/cosmos.ts`, add two entries to the end of `CONTAINER_SPECS`:

```ts
  { id: 'settings', partitionKey: '/id' },
  { id: 'accountLines', partitionKey: '/playerId' },
```

two getters to `containers`:

```ts
  get settings() { return container('settings'); },
  get accountLines() { return container('accountLines'); },
```

and append:

```ts
/** A document by id, or null — whether Cosmos answers 404 or an empty resource. */
export async function readItem<T>(target: Container, id: string, partitionKey: string): Promise<T | null> {
  try {
    const { resource } = await target.item(id, partitionKey).read<T>();
    return resource ?? null;
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: number }).code === 404) return null;
    throw error;
  }
}

/**
 * writeSlot for any container: a replace under If-Match, for withEtagRetry's
 * write step. A 412 propagates so withEtagRetry re-reads and re-applies.
 */
export async function replaceWithEtag<T extends { id: string }>(
  target: Container,
  doc: T,
  partitionKey: string,
  etag: string,
): Promise<void> {
  await target.item(doc.id, partitionKey).replace(doc, {
    accessCondition: { type: 'IfMatch', condition: etag },
  });
}
```

- [ ] **Step 4: Run the infra tests**

Run: `cd api && npx vitest run tests/infra/cosmos.test.ts && npx tsc --noEmit`
Expected: PASS, and `tsc` prints nothing.

- [ ] **Step 5: Write the failing service tests**

Create `api/tests/services/billingService.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RatesDoc } from '../../src/domain/types.js';

const { readItemMock, replaceMock, settingsCreateMock, slotsQueryMock, linesQueryMock } = vi.hoisted(() => ({
  readItemMock: vi.fn(), replaceMock: vi.fn(), settingsCreateMock: vi.fn(),
  slotsQueryMock: vi.fn(), linesQueryMock: vi.fn(),
}));

// withEtagRetry is the real one: it only calls the closures it is given.
vi.mock('../../src/infra/cosmos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/infra/cosmos.js')>();
  return {
    withEtagRetry: actual.withEtagRetry,
    ConflictExhausted: actual.ConflictExhausted,
    readItem: readItemMock,
    replaceWithEtag: replaceMock,
    containers: {
      settings: { items: { create: settingsCreateMock } },
      slots: { items: { query: slotsQueryMock } },
      accountLines: { items: { query: linesQueryMock } },
    },
  };
});

import { changePeriods, hasAccountLines, loadBillableSlots, loadLines, loadPeriods } from '../../src/services/billingService.js';

const stored: RatesDoc = { id: 'rates', periods: [], updatedBy: null, updatedAt: null, _etag: 'e1' };
const period = { id: 'rate_a', from: '2026-09-01', to: null, pencePerHour: 500, note: '' };
const NOW = new Date('2026-09-11T10:00:00.000Z');

beforeEach(() => {
  vi.resetAllMocks();
  replaceMock.mockResolvedValue(undefined);
  settingsCreateMock.mockResolvedValue({});
  slotsQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
  linesQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
});

describe('loadPeriods', () => {
  it('reads the periods, and treats a missing document as none', async () => {
    readItemMock.mockResolvedValueOnce(null);
    expect(await loadPeriods()).toEqual([]);
    readItemMock.mockResolvedValueOnce({ ...stored, periods: [period] });
    expect(await loadPeriods()).toEqual([period]);
  });
});

describe('changePeriods', () => {
  it('creates the empty document the first time, then writes the change under its etag', async () => {
    readItemMock.mockResolvedValueOnce(null).mockResolvedValue(stored);

    const result = await changePeriods(() => ({ periods: [period] }), 'p_admin', NOW);

    expect(settingsCreateMock).toHaveBeenCalledWith({ id: 'rates', periods: [], updatedBy: null, updatedAt: null });
    expect(replaceMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ periods: [period], updatedBy: 'p_admin', updatedAt: NOW.toISOString() }),
      'rates',
      'e1',
    );
    expect(result).toEqual({ periods: [period] });
  });

  it('passes the rules’ refusal back, not-found included, and writes nothing', async () => {
    readItemMock.mockResolvedValue(stored);

    const result = await changePeriods(() => ({ error: 'rate period not found', notFound: true }), 'p_admin', NOW);

    expect(result).toEqual({ error: 'rate period not found', notFound: true });
    expect(replaceMock).not.toHaveBeenCalled();
    expect(settingsCreateMock).not.toHaveBeenCalled();
  });
});

describe('loadBillableSlots', () => {
  it('reads finished slots from London midnight on the billing start, optionally for one player', async () => {
    await loadBillableSlots('2026-09-01', NOW, 'p_bo');

    const spec = slotsQueryMock.mock.calls[0]![0] as { query: string; parameters: Array<{ name: string; value: string }> };
    expect(spec.query).toContain('c.startsAt >= @from AND c.endsAt < @now');
    expect(spec.query).toContain('EXISTS (SELECT VALUE b FROM b IN c.bookings WHERE b.playerId = @id)');
    expect(spec.parameters).toEqual([
      { name: '@from', value: '2026-08-31T23:00:00.000Z' }, // midnight BST
      { name: '@now', value: NOW.toISOString() },
      { name: '@id', value: 'p_bo' },
    ]);
  });
});

describe('loadLines and hasAccountLines', () => {
  it('reads one player’s lines inside their partition', async () => {
    await loadLines('p_bo');
    expect(linesQueryMock).toHaveBeenCalledWith(
      { query: 'SELECT * FROM c WHERE c.playerId = @id', parameters: [{ name: '@id', value: 'p_bo' }] },
      { partitionKey: 'p_bo' },
    );
  });

  it('says whether a player has any line at all', async () => {
    linesQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [{ id: 'l1' }] }) });
    expect(await hasAccountLines('p_bo')).toBe(true);
    linesQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
    expect(await hasAccountLines('p_bo')).toBe(false);
  });
});
```

- [ ] **Step 6: Run them and watch them fail**

Run: `cd api && npx vitest run tests/services/billingService.test.ts`
Expected: FAIL — `Failed to load url ../../src/services/billingService.js`.

- [ ] **Step 7: Write the service**

Create `api/src/services/billingService.ts`:

```ts
import { containers, readItem, replaceWithEtag, withEtagRetry } from '../infra/cosmos.js';
import { londonMidnight } from '../domain/week.js';
import type { PeriodsResult } from '../domain/billing.js';
import type { AccountLine, RatePeriod, RatesDoc, SlotDoc } from '../domain/types.js';

const RATES_ID = 'rates';

const readRates = (): Promise<RatesDoc | null> => readItem<RatesDoc>(containers.settings, RATES_ID, RATES_ID);

export async function loadPeriods(): Promise<RatePeriod[]> {
  return (await readRates())?.periods ?? [];
}

/**
 * The rates document does not exist until the first period is saved. A 409 on
 * creating it means another request created it first, which is just as good.
 */
async function ensureRatesDoc(): Promise<void> {
  if ((await readRates()) !== null) return;
  try {
    await containers.settings.items.create<RatesDoc>({ id: RATES_ID, periods: [], updatedBy: null, updatedAt: null });
  } catch (error) {
    if (!(typeof error === 'object' && error !== null && (error as { code?: number }).code === 409)) throw error;
  }
}

/**
 * Apply a rule from domain/billing.ts to the stored periods and write the
 * result under If-Match. On a clash the document is re-read and the rule
 * re-applied, so the overlap check always runs against what is really stored.
 */
export async function changePeriods(
  change: (periods: RatePeriod[]) => PeriodsResult,
  adminId: string,
  now: Date = new Date(),
): Promise<PeriodsResult> {
  await ensureRatesDoc();
  let notFound = false;
  const written = await withEtagRetry<RatesDoc>(
    async () => {
      const doc = await readRates();
      return doc ? { doc } : null;
    },
    (doc) => {
      const result = change(doc.periods);
      if ('error' in result) {
        notFound = result.notFound === true;
        return { error: result.error };
      }
      return { ...doc, periods: result.periods, updatedBy: adminId, updatedAt: now.toISOString() };
    },
    (doc, etag) => replaceWithEtag(containers.settings, doc, RATES_ID, etag),
  );
  if ('error' in written) return notFound ? { error: written.error, notFound: true } : { error: written.error };
  return { periods: written.doc.periods };
}

/**
 * Finished slots from London midnight on the billing start. The slots
 * container is partitioned by /id, so this fans out over every slot — bounded
 * by the billing start (spec §8). One player's statement narrows it to slots
 * that player is on.
 */
export async function loadBillableSlots(start: string, now: Date, playerId?: string): Promise<SlotDoc[]> {
  const mine = playerId === undefined
    ? ''
    : ' AND EXISTS (SELECT VALUE b FROM b IN c.bookings WHERE b.playerId = @id)';
  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: `SELECT * FROM c WHERE c.startsAt >= @from AND c.endsAt < @now${mine}`,
    parameters: [
      { name: '@from', value: londonMidnight(start).toISOString() },
      { name: '@now', value: now.toISOString() },
      ...(playerId === undefined ? [] : [{ name: '@id', value: playerId }]),
    ],
  }).fetchAll();
  return resources;
}

export async function loadLines(playerId?: string): Promise<AccountLine[]> {
  const query = playerId === undefined
    ? containers.accountLines.items.query<AccountLine>({ query: 'SELECT * FROM c' })
    : containers.accountLines.items.query<AccountLine>(
      { query: 'SELECT * FROM c WHERE c.playerId = @id', parameters: [{ name: '@id', value: playerId }] },
      { partitionKey: playerId },
    );
  const { resources } = await query.fetchAll();
  return resources;
}

export async function hasAccountLines(playerId: string): Promise<boolean> {
  const { resources } = await containers.accountLines.items.query<{ id: string }>(
    { query: 'SELECT TOP 1 c.id FROM c WHERE c.playerId = @id', parameters: [{ name: '@id', value: playerId }] },
    { partitionKey: playerId },
  ).fetchAll();
  return resources.length > 0;
}
```

- [ ] **Step 8: Run the service tests, then the whole suite**

Run: `cd api && npx vitest run tests/services/billingService.test.ts && npm test && npx tsc --noEmit`
Expected: PASS everywhere, and `tsc` prints nothing.

- [ ] **Step 9: Commit**

```bash
git add api/src/infra/cosmos.ts api/src/services/billingService.ts api/tests/infra/cosmos.test.ts api/tests/services/billingService.test.ts
git commit -m "feat: billing storage — two containers, a generic guarded write, and the billing service" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 6: Rate routes

**Files:**
- Create: `api/src/routes/billing.ts`
- Modify: `api/src/index.ts`
- Test: `api/tests/routes/billing-rates.test.ts`

**Interfaces:**
- Consumes: `upsertPeriod`, `removePeriod`, `PeriodInput`, `PeriodsResult` (Task 2); `loadPeriods`, `changePeriods` (Task 5); `requireAdmin`; `json`, `problem`; `ConflictExhausted`.
- Produces: handlers `listRates`, `saveRate`, `deleteRate` in `api/src/routes/billing.ts`; routes `GET|POST /api/manage/rates`, `DELETE /api/manage/rates/{id}`. Responses: `200 { periods: RatePeriod[] }`; `400|404 { error }`; `409 { error: 'someone else just changed the rates — please try again' }`.

- [ ] **Step 1: Write the failing tests**

Create `api/tests/routes/billing-rates.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HttpRequest } from '@azure/functions';
import type { PlayerDoc, RatePeriod } from '../../src/domain/types.js';
import type { PeriodsResult } from '../../src/domain/billing.js';

const { requireAdminMock } = vi.hoisted(() => ({ requireAdminMock: vi.fn() }));
vi.mock('../../src/infra/auth.js', () => ({ requireAdmin: requireAdminMock, requirePlayer: vi.fn() }));

const { FakeConflictExhausted } = vi.hoisted(() => ({ FakeConflictExhausted: class extends Error {} }));
vi.mock('../../src/infra/cosmos.js', () => ({ ConflictExhausted: FakeConflictExhausted, containers: {} }));

const { loadPeriodsMock, changePeriodsMock } = vi.hoisted(() => ({
  loadPeriodsMock: vi.fn(), changePeriodsMock: vi.fn(),
}));
vi.mock('../../src/services/billingService.js', () => ({
  loadPeriods: loadPeriodsMock, changePeriods: changePeriodsMock,
  loadBillableSlots: vi.fn(), loadLines: vi.fn(), hasAccountLines: vi.fn(),
}));

import { deleteRate, listRates, saveRate } from '../../src/routes/billing.js';

const admin: PlayerDoc = {
  id: 'p_admin', email: 'admin@example.com', name: 'Ada', rank: 6, categoryId: 'cat',
  status: 'APPROVED', isAdmin: true, createdAt: '2026-01-01T00:00:00.000Z',
};
const autumn: RatePeriod = { id: 'rate_a', from: '2026-09-01', to: '2026-12-31', pencePerHour: 500, note: '' };
const spring: RatePeriod = { id: 'rate_b', from: '2027-01-01', to: null, pencePerHour: 600, note: '' };

const request = (body?: unknown, id?: string): HttpRequest =>
  ({ params: id ? { id } : {}, json: async () => body }) as unknown as HttpRequest;

beforeEach(() => {
  vi.resetAllMocks();
  requireAdminMock.mockResolvedValue({ player: admin });
  // Run the route's own rule against a stored list, as changePeriods does.
  changePeriodsMock.mockImplementation(async (change: (p: RatePeriod[]) => PeriodsResult) => change([autumn]));
});

describe('listRates', () => {
  it('lists the periods oldest first', async () => {
    loadPeriodsMock.mockResolvedValue([spring, autumn]);
    const res = await listRates(request());
    expect(res.jsonBody).toEqual({ periods: [autumn, spring] });
  });
});

describe('saveRate', () => {
  it('adds a period under a server-chosen rate_ id, as the signed-in admin', async () => {
    const res = await saveRate(request({ from: '2027-01-01', to: null, pencePerHour: 600, note: 'Spring' }));

    expect(res.status).toBe(200);
    const { periods } = res.jsonBody as { periods: RatePeriod[] };
    expect(periods[1]).toMatchObject({ from: '2027-01-01', pencePerHour: 600, note: 'Spring' });
    expect(periods[1]!.id).toMatch(/^rate_[0-9a-f-]{36}$/);
    expect(changePeriodsMock).toHaveBeenCalledWith(expect.any(Function), 'p_admin');
  });

  it('refuses an overlap with 400 and the rules’ wording', async () => {
    const res = await saveRate(request({ from: '2026-12-01', to: null, pencePerHour: 600 }));
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'that period overlaps 1 Sept 2026 – 31 Dec 2026' });
  });

  it('answers 404 for an edit to a period that is not there', async () => {
    const res = await saveRate(request({ id: 'rate_gone', from: '2027-01-01', to: null, pencePerHour: 600 }));
    expect(res.status).toBe(404);
  });

  it('answers 409 in its own words when the rates keep changing underneath it', async () => {
    changePeriodsMock.mockRejectedValue(new FakeConflictExhausted());
    const res = await saveRate(request({ from: '2027-01-01', to: null, pencePerHour: 600 }));
    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({ error: 'someone else just changed the rates — please try again' });
  });

  it('passes a refusal from the admin guard straight back', async () => {
    requireAdminMock.mockResolvedValue({ response: { status: 403, jsonBody: { error: 'admin only' } } });
    expect((await saveRate(request({}))).status).toBe(403);
    expect(changePeriodsMock).not.toHaveBeenCalled();
  });
});

describe('deleteRate', () => {
  it('removes the period', async () => {
    const res = await deleteRate(request(undefined, 'rate_a'));
    expect(res.jsonBody).toEqual({ periods: [] });
  });

  it('answers 404 for a period that is not there', async () => {
    expect((await deleteRate(request(undefined, 'rate_gone'))).status).toBe(404);
  });
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd api && npx vitest run tests/routes/billing-rates.test.ts`
Expected: FAIL — `Failed to load url ../../src/routes/billing.js`.

- [ ] **Step 3: Write the rate routes**

Create `api/src/routes/billing.ts`:

```ts
import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { requireAdmin } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import { ConflictExhausted } from '../infra/cosmos.js';
import { removePeriod, upsertPeriod, type PeriodInput, type PeriodsResult } from '../domain/billing.js';
import { changePeriods, loadPeriods } from '../services/billingService.js';

/**
 * ConflictExhausted's own message talks about a booking; a rate or a line is
 * not one, so the billing routes answer that 409 in their own words.
 */
const RATES_CONFLICT = 'someone else just changed the rates — please try again';

function periodsAnswer(result: PeriodsResult): HttpResponseInit {
  if ('error' in result) return problem(result.notFound ? 404 : 400, result.error);
  return json(200, { periods: result.periods });
}

async function guardRates(change: () => Promise<PeriodsResult>): Promise<HttpResponseInit> {
  try {
    return periodsAnswer(await change());
  } catch (error) {
    if (error instanceof ConflictExhausted) return problem(409, RATES_CONFLICT);
    throw error;
  }
}

export async function listRates(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const periods = [...await loadPeriods()].sort((a, b) => a.from.localeCompare(b.from));
  return json(200, { periods });
}

export async function saveRate(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const body = (await req.json().catch(() => null)) as PeriodInput | null;
  if (!body || typeof body !== 'object') return problem(400, 'a rate period is required');
  const input: PeriodInput = {
    ...(typeof body.id === 'string' ? { id: body.id } : {}),
    from: body.from, to: body.to, pencePerHour: body.pencePerHour, note: body.note,
  };
  // Chosen once, outside the retry: a re-applied change must add the same period.
  const newId = `rate_${crypto.randomUUID()}`;
  return guardRates(() => changePeriods((periods) => upsertPeriod(periods, input, newId), auth.player.id));
}

export async function deleteRate(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const id = req.params.id ?? '';
  return guardRates(() => changePeriods((periods) => removePeriod(periods, id), auth.player.id));
}

// `manage/`, not `admin/`: the Functions host reserves the admin prefix.
app.http('listRates', { methods: ['GET'], route: 'manage/rates', authLevel: 'anonymous', handler: listRates });
app.http('saveRate', { methods: ['POST'], route: 'manage/rates', authLevel: 'anonymous', handler: saveRate });
app.http('deleteRate', { methods: ['DELETE'], route: 'manage/rates/{id}', authLevel: 'anonymous', handler: deleteRate });
```

In `api/src/index.ts`, add after `import './routes/history.js';`:

```ts
import './routes/billing.js';
```

- [ ] **Step 4: Run the tests and the type check**

Run: `cd api && npx vitest run tests/routes/billing-rates.test.ts && npx tsc --noEmit`
Expected: PASS, and `tsc` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add api/src/routes/billing.ts api/src/index.ts api/tests/routes/billing-rates.test.ts
git commit -m "feat: routes to list, save and delete rate periods" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 7: Adding, editing and deleting account lines

**Files:**
- Modify: `api/src/services/billingService.ts`, `api/src/routes/billing.ts`
- Test: `api/tests/services/billingService-lines.test.ts`, `api/tests/routes/billing-lines.test.ts`

**Interfaces:**
- Consumes: `lineError`, `BATCH_ID` (Task 4); `readItem`, `replaceWithEtag`, `withEtagRetry`, `containers.accountLines`, `containers.players` (Task 5); `loadPlayers(ids: string[]): Promise<Map<string, PlayerDoc>>` from `services/slotService.ts` (existing).
- Produces:
  - `services/billingService.ts`: `createLine(line: AccountLine): Promise<'created' | 'exists'>`; `updateLine(playerId: string, lineId: string, change: (line: AccountLine) => AccountLine | { error: string }): Promise<{ line: AccountLine } | { error: string; notFound?: true }>`; `removeLine(playerId: string, lineId: string): Promise<boolean>`; `allPlayerIds(): Promise<string[]>`.
  - `routes/billing.ts`: handlers `addLines`, `editLine`, `deleteLine`. `POST /api/manage/accounts/lines` → `201 { created: string[], alreadyPresent: string[] }`; `PATCH /api/manage/accounts/{playerId}/lines/{lineId}` → `200 { line }`; `DELETE` the same path → `200 { deleted: lineId }`. A lost race answers `409 { error: 'someone else just changed this line — please try again' }`.

- [ ] **Step 1: Write the failing service tests**

Create `api/tests/services/billingService-lines.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AccountLine } from '../../src/domain/types.js';

const { readItemMock, replaceMock, createMock, lineItemMock, deleteMock, playersQueryMock } = vi.hoisted(() => ({
  readItemMock: vi.fn(), replaceMock: vi.fn(), createMock: vi.fn(),
  lineItemMock: vi.fn(), deleteMock: vi.fn(), playersQueryMock: vi.fn(),
}));

vi.mock('../../src/infra/cosmos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/infra/cosmos.js')>();
  return {
    withEtagRetry: actual.withEtagRetry,
    ConflictExhausted: actual.ConflictExhausted,
    readItem: readItemMock,
    replaceWithEtag: replaceMock,
    containers: {
      accountLines: { items: { create: createMock }, item: lineItemMock },
      players: { items: { query: playersQueryMock } },
    },
  };
});

import { allPlayerIds, createLine, removeLine, updateLine } from '../../src/services/billingService.js';

const stored: AccountLine = {
  id: 'line_1', playerId: 'p_bo', kind: 'PAYMENT', date: '2026-09-11', amountPence: 2000,
  label: null, method: 'CASH', note: '', batchId: null,
  createdBy: 'p_admin', createdAt: '2026-09-11T10:00:00.000Z', updatedBy: null, updatedAt: null, _etag: 'e1',
};

beforeEach(() => {
  vi.resetAllMocks();
  lineItemMock.mockReturnValue({ delete: deleteMock });
  replaceMock.mockResolvedValue(undefined);
});

describe('createLine', () => {
  it('reports a new line as created, and one whose id is already there as existing', async () => {
    createMock.mockResolvedValueOnce({});
    expect(await createLine(stored)).toBe('created');
    createMock.mockRejectedValueOnce({ code: 409 });
    expect(await createLine(stored)).toBe('exists');
  });

  it('rethrows any other failure', async () => {
    createMock.mockRejectedValueOnce({ code: 503 });
    await expect(createLine(stored)).rejects.toEqual({ code: 503 });
  });
});

describe('updateLine', () => {
  it('reads the line in its player’s partition and writes the change under its etag', async () => {
    readItemMock.mockResolvedValue(stored);

    const result = await updateLine('p_bo', 'line_1', (line) => ({ ...line, amountPence: 2500 }));

    expect(readItemMock).toHaveBeenCalledWith(expect.anything(), 'line_1', 'p_bo');
    expect(replaceMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ amountPence: 2500 }), 'p_bo', 'e1');
    expect(result).toEqual({ line: { ...stored, amountPence: 2500 } });
  });

  it('says not found for a line that is not there', async () => {
    readItemMock.mockResolvedValue(null);
    expect(await updateLine('p_bo', 'line_x', (l) => l)).toEqual({ error: 'line not found', notFound: true });
  });

  it('passes the change’s refusal back without writing', async () => {
    readItemMock.mockResolvedValue(stored);
    expect(await updateLine('p_bo', 'line_1', () => ({ error: 'a payment must be more than zero' })))
      .toEqual({ error: 'a payment must be more than zero' });
    expect(replaceMock).not.toHaveBeenCalled();
  });
});

describe('removeLine', () => {
  it('deletes the line from its player’s partition, and says false when it was not there', async () => {
    deleteMock.mockResolvedValueOnce({});
    expect(await removeLine('p_bo', 'line_1')).toBe(true);
    expect(lineItemMock).toHaveBeenCalledWith('line_1', 'p_bo');
    deleteMock.mockRejectedValueOnce({ code: 404 });
    expect(await removeLine('p_bo', 'line_1')).toBe(false);
  });
});

describe('allPlayerIds', () => {
  it('lists every player id', async () => {
    playersQueryMock.mockReturnValue({ fetchAll: async () => ({ resources: ['p_bo', 'p_cy'] }) });
    expect(await allPlayerIds()).toEqual(['p_bo', 'p_cy']);
    expect(playersQueryMock).toHaveBeenCalledWith({ query: 'SELECT VALUE c.id FROM c' });
  });
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd api && npx vitest run tests/services/billingService-lines.test.ts`
Expected: FAIL — `createLine is not a function`.

- [ ] **Step 3: Add the service functions**

In `api/src/services/billingService.ts`, add below the existing functions:

```ts
function hasCode(error: unknown, code: number): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: number }).code === code;
}

/**
 * 'exists' when a line with this id is already stored. A bulk item's id is
 * `${batchId}_${playerId}`, so that is how a resent submission recognises the
 * lines it wrote the first time (spec §7.3).
 */
export async function createLine(line: AccountLine): Promise<'created' | 'exists'> {
  try {
    await containers.accountLines.items.create(line);
    return 'created';
  } catch (error) {
    if (hasCode(error, 409)) return 'exists';
    throw error;
  }
}

/** Apply `change` to the stored line — never to a copy an admin loaded earlier. */
export async function updateLine(
  playerId: string,
  lineId: string,
  change: (line: AccountLine) => AccountLine | { error: string },
): Promise<{ line: AccountLine } | { error: string; notFound?: true }> {
  const written = await withEtagRetry<AccountLine>(
    async () => {
      const doc = await readItem<AccountLine>(containers.accountLines, lineId, playerId);
      return doc ? { doc } : null;
    },
    change,
    (doc, etag) => replaceWithEtag(containers.accountLines, doc, playerId, etag),
  );
  if ('error' in written) {
    return written.error === 'not found' ? { error: 'line not found', notFound: true } : { error: written.error };
  }
  return { line: written.doc };
}

/** True if a line was deleted, false if there was none to delete. */
export async function removeLine(playerId: string, lineId: string): Promise<boolean> {
  try {
    await containers.accountLines.item(lineId, playerId).delete();
    return true;
  } catch (error) {
    if (hasCode(error, 404)) return false;
    throw error;
  }
}

export async function allPlayerIds(): Promise<string[]> {
  const { resources } = await containers.players.items.query<string>({ query: 'SELECT VALUE c.id FROM c' }).fetchAll();
  return resources;
}
```

- [ ] **Step 4: Run the service tests**

Run: `cd api && npx vitest run tests/services/billingService-lines.test.ts && npx tsc --noEmit`
Expected: PASS, and `tsc` prints nothing.

- [ ] **Step 5: Write the failing route tests**

Create `api/tests/routes/billing-lines.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HttpRequest } from '@azure/functions';
import type { AccountLine, PlayerDoc } from '../../src/domain/types.js';

const { requireAdminMock } = vi.hoisted(() => ({ requireAdminMock: vi.fn() }));
vi.mock('../../src/infra/auth.js', () => ({ requireAdmin: requireAdminMock, requirePlayer: vi.fn() }));

const { FakeConflictExhausted } = vi.hoisted(() => ({ FakeConflictExhausted: class extends Error {} }));
vi.mock('../../src/infra/cosmos.js', () => ({ ConflictExhausted: FakeConflictExhausted, containers: {} }));

const { createLineMock, updateLineMock, removeLineMock } = vi.hoisted(() => ({
  createLineMock: vi.fn(), updateLineMock: vi.fn(), removeLineMock: vi.fn(),
}));
vi.mock('../../src/services/billingService.js', () => ({
  createLine: createLineMock, updateLine: updateLineMock, removeLine: removeLineMock,
  loadPeriods: vi.fn(), changePeriods: vi.fn(), loadBillableSlots: vi.fn(), loadLines: vi.fn(),
  hasAccountLines: vi.fn(), allPlayerIds: vi.fn(),
}));

const { loadPlayersMock } = vi.hoisted(() => ({ loadPlayersMock: vi.fn() }));
vi.mock('../../src/services/slotService.js', () => ({ loadPlayers: loadPlayersMock }));

import { addLines, deleteLine, editLine } from '../../src/routes/billing.js';

function player(id: string): PlayerDoc {
  return {
    id, email: `${id}@example.com`, name: id, rank: 10, categoryId: 'cat',
    status: 'APPROVED', isAdmin: id === 'p_admin', createdAt: '2026-01-01T00:00:00.000Z',
  };
}

const post = (body: unknown): HttpRequest => ({ params: {}, json: async () => body }) as unknown as HttpRequest;
const onLine = (body: unknown, playerId = 'p_bo', lineId = 'line_1'): HttpRequest =>
  ({ params: { playerId, lineId }, json: async () => body }) as unknown as HttpRequest;

const BATCH = 'batch_3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b';
const payment = { kind: 'PAYMENT', playerId: 'p_bo', date: '2026-09-11', amountPence: 2000, method: 'CASH', note: 'Thanks' };
const item = { kind: 'ITEM', date: '2026-09-11', amountPence: 1500, label: '  Club t-shirt  ', note: '' };

const stored: AccountLine = {
  id: 'line_1', playerId: 'p_bo', kind: 'PAYMENT', date: '2026-09-11', amountPence: 2000,
  label: null, method: 'CASH', note: '', batchId: null,
  createdBy: 'p_admin', createdAt: '2026-09-11T10:00:00.000Z', updatedBy: null, updatedAt: null,
};

beforeEach(() => {
  vi.resetAllMocks();
  requireAdminMock.mockResolvedValue({ player: player('p_admin') });
  loadPlayersMock.mockImplementation(async (ids: string[]) =>
    new Map(ids.filter((id) => id !== 'p_ghost').map((id) => [id, player(id)])));
  createLineMock.mockResolvedValue('created');
});

describe('addLines', () => {
  it('records a payment for one player under a line_ id, stamped with the admin', async () => {
    const res = await addLines(post(payment));

    expect(res.status).toBe(201);
    const line = createLineMock.mock.calls[0]![0] as AccountLine;
    expect(line).toMatchObject({
      playerId: 'p_bo', kind: 'PAYMENT', date: '2026-09-11', amountPence: 2000, method: 'CASH',
      label: null, note: 'Thanks', batchId: null, createdBy: 'p_admin', updatedBy: null, updatedAt: null,
    });
    expect(line.id).toMatch(/^line_[0-9a-f-]{36}$/);
    expect(res.jsonBody).toEqual({ created: [line.id], alreadyPresent: [] });
  });

  it('adds one item line per player under the batch id, with the label trimmed', async () => {
    const res = await addLines(post({ ...item, playerIds: ['p_bo', 'p_cy'], batchId: BATCH }));

    expect(res.status).toBe(201);
    expect(createLineMock.mock.calls.map((c) => (c[0] as AccountLine).id))
      .toEqual([`${BATCH}_p_bo`, `${BATCH}_p_cy`]);
    expect(createLineMock.mock.calls[0]![0]).toMatchObject({ label: 'Club t-shirt', method: null, batchId: BATCH });
  });

  it('completes a resent batch without duplicating the lines it already wrote', async () => {
    createLineMock.mockResolvedValueOnce('exists').mockResolvedValueOnce('created');
    const res = await addLines(post({ ...item, playerIds: ['p_bo', 'p_cy'], batchId: BATCH }));
    expect(res.jsonBody).toEqual({ created: [`${BATCH}_p_cy`], alreadyPresent: [`${BATCH}_p_bo`] });
  });

  it('gives a single item without a batch a line_ id', async () => {
    await addLines(post({ ...item, playerIds: ['p_bo'] }));
    expect((createLineMock.mock.calls[0]![0] as AccountLine).id).toMatch(/^line_/);
  });

  it.each([
    [{ ...item, playerIds: ['p_bo', 'p_cy'] }, 'a batchId is required to add an item to several players'],
    [{ ...item, playerIds: ['p_bo'], batchId: 'batch_x/y' }, 'batchId must be batch_ followed by 8 to 64 letters, digits or hyphens'],
    [{ ...item, playerIds: [] }, 'playerIds must list at least one player'],
    [{ ...item, playerIds: ['p_bo'], amountPence: 0 }, 'an item needs an amount that is not zero'],
    [{ ...payment, playerId: undefined, playerIds: ['p_bo'] }, 'playerId is required'],
    [{ ...payment, batchId: BATCH }, 'a payment is recorded for one player, without a batchId'],
  ])('refuses %o and writes nothing', async (body, error) => {
    const res = await addLines(post(body));
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error });
    expect(createLineMock).not.toHaveBeenCalled();
  });

  it('refuses the whole submission when any player does not exist, naming them', async () => {
    const res = await addLines(post({ ...item, playerIds: ['p_bo', 'p_ghost'], batchId: BATCH }));
    expect(res.status).toBe(404);
    expect(res.jsonBody).toEqual({ error: 'no such player: p_ghost' });
    expect(createLineMock).not.toHaveBeenCalled();
  });
});

describe('editLine', () => {
  // Run the route's own change against the stored line, as updateLine does.
  beforeEach(() => {
    updateLineMock.mockImplementation(async (_p: string, _l: string, change: (l: AccountLine) => AccountLine | { error: string }) => {
      const next = change(stored);
      return 'error' in next ? next : { line: next };
    });
  });

  it('applies the fields it is sent and stamps who changed it', async () => {
    const res = await editLine(onLine({ amountPence: 2500, note: 'Corrected' }));

    expect(res.status).toBe(200);
    expect((res.jsonBody as { line: AccountLine }).line).toMatchObject({
      amountPence: 2500, note: 'Corrected', method: 'CASH', updatedBy: 'p_admin',
    });
    expect(updateLineMock).toHaveBeenCalledWith('p_bo', 'line_1', expect.any(Function));
  });

  it('refuses a change that breaks the rules', async () => {
    const res = await editLine(onLine({ amountPence: -5 }));
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'a payment must be more than zero' });
  });

  it('answers 404 for a line that is not there', async () => {
    updateLineMock.mockResolvedValue({ error: 'line not found', notFound: true });
    expect((await editLine(onLine({ note: 'x' }))).status).toBe(404);
  });

  it('answers 409 in its own words when the line keeps changing underneath it', async () => {
    updateLineMock.mockRejectedValue(new FakeConflictExhausted());
    const res = await editLine(onLine({ note: 'x' }));
    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({ error: 'someone else just changed this line — please try again' });
  });
});

describe('deleteLine', () => {
  it('deletes the line, or answers 404 when there is none', async () => {
    removeLineMock.mockResolvedValueOnce(true);
    expect((await deleteLine(onLine(undefined))).jsonBody).toEqual({ deleted: 'line_1' });
    expect(removeLineMock).toHaveBeenCalledWith('p_bo', 'line_1');
    removeLineMock.mockResolvedValueOnce(false);
    expect((await deleteLine(onLine(undefined))).status).toBe(404);
  });
});
```

- [ ] **Step 6: Run them and watch them fail**

Run: `cd api && npx vitest run tests/routes/billing-lines.test.ts`
Expected: FAIL — `addLines is not a function`.

- [ ] **Step 7: Write the line routes**

In `api/src/routes/billing.ts`, replace the two domain/service import lines

```ts
import { removePeriod, upsertPeriod, type PeriodInput, type PeriodsResult } from '../domain/billing.js';
import { changePeriods, loadPeriods } from '../services/billingService.js';
```

with

```ts
import {
  BATCH_ID, lineError, removePeriod, upsertPeriod, type PeriodInput, type PeriodsResult,
} from '../domain/billing.js';
import {
  changePeriods, createLine, loadPeriods, removeLine, updateLine,
} from '../services/billingService.js';
import { loadPlayers } from '../services/slotService.js';
import type { AccountLine, PaymentMethod } from '../domain/types.js';
```

and add above the `app.http` registrations:

```ts
const LINE_CONFLICT = 'someone else just changed this line — please try again';

interface LineBody {
  kind?: unknown;
  playerId?: unknown;
  playerIds?: unknown;
  batchId?: unknown;
  date?: unknown;
  amountPence?: unknown;
  label?: unknown;
  method?: unknown;
  note?: unknown;
}

const trimmed = (value: unknown): unknown => (typeof value === 'string' ? value.trim() : value);

/**
 * An item for one or more players, or a payment for one. Every player is
 * checked before anything is written, because a bulk item cannot be one atomic
 * write (each player's lines are their own partition) — and each bulk line's id
 * is `${batchId}_${playerId}`, so a resent submission completes the batch
 * without duplicating it.
 */
export async function addLines(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const body = (await req.json().catch(() => null)) as LineBody | null;
  if (!body || typeof body !== 'object') return problem(400, 'an account line is required');

  const invalid = lineError({ ...body, label: trimmed(body.label) });
  if (invalid) return problem(400, invalid);

  let playerIds: string[];
  if (body.kind === 'ITEM') {
    if (!Array.isArray(body.playerIds) || body.playerIds.length === 0
      || !body.playerIds.every((id) => typeof id === 'string' && id !== '')) {
      return problem(400, 'playerIds must list at least one player');
    }
    playerIds = [...new Set(body.playerIds as string[])];
    if (body.batchId !== undefined && (typeof body.batchId !== 'string' || !BATCH_ID.test(body.batchId))) {
      return problem(400, 'batchId must be batch_ followed by 8 to 64 letters, digits or hyphens');
    }
    if (body.batchId === undefined && playerIds.length > 1) {
      return problem(400, 'a batchId is required to add an item to several players');
    }
  } else {
    if (typeof body.playerId !== 'string' || body.playerId === '') return problem(400, 'playerId is required');
    if (body.batchId !== undefined) return problem(400, 'a payment is recorded for one player, without a batchId');
    playerIds = [body.playerId];
  }

  const players = await loadPlayers(playerIds);
  const missing = playerIds.filter((id) => !players.has(id));
  if (missing.length > 0) return problem(404, `no such player: ${missing.join(', ')}`);

  const batchId = typeof body.batchId === 'string' ? body.batchId : null;
  const createdAt = new Date().toISOString();
  const created: string[] = [];
  const alreadyPresent: string[] = [];

  for (const playerId of playerIds) {
    // lineError has vouched for every field by this point.
    const line: AccountLine = {
      id: batchId === null ? `line_${crypto.randomUUID()}` : `${batchId}_${playerId}`,
      playerId,
      kind: body.kind as AccountLine['kind'],
      date: body.date as string,
      amountPence: body.amountPence as number,
      label: body.kind === 'ITEM' ? (trimmed(body.label) as string) : null,
      method: body.kind === 'PAYMENT' ? (body.method as PaymentMethod) : null,
      note: typeof body.note === 'string' ? body.note : '',
      batchId,
      createdBy: auth.player.id,
      createdAt,
      updatedBy: null,
      updatedAt: null,
    };
    ((await createLine(line)) === 'created' ? created : alreadyPresent).push(line.id);
  }

  return json(201, { created, alreadyPresent });
}

/** Changes a line's date, amount, label (items) or method (payments), and note. */
export async function editLine(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const playerId = req.params.playerId ?? '';
  const lineId = req.params.lineId ?? '';
  const body = (await req.json().catch(() => null)) as LineBody | null;
  if (!body || typeof body !== 'object') return problem(400, 'nothing to change');
  const updatedAt = new Date().toISOString();

  try {
    const result = await updateLine(playerId, lineId, (line) => {
      const next = {
        ...line,
        ...(body.date !== undefined ? { date: body.date } : {}),
        ...(body.amountPence !== undefined ? { amountPence: body.amountPence } : {}),
        ...(line.kind === 'ITEM' && body.label !== undefined ? { label: trimmed(body.label) } : {}),
        ...(line.kind === 'PAYMENT' && body.method !== undefined ? { method: body.method } : {}),
        ...(body.note !== undefined ? { note: body.note } : {}),
        updatedBy: auth.player.id,
        updatedAt,
      };
      const invalid = lineError(next);
      return invalid ? { error: invalid } : (next as AccountLine);
    });
    if ('error' in result) return problem(result.notFound ? 404 : 400, result.error);
    return json(200, { line: result.line });
  } catch (error) {
    if (error instanceof ConflictExhausted) return problem(409, LINE_CONFLICT);
    throw error;
  }
}

export async function deleteLine(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const lineId = req.params.lineId ?? '';
  const removed = await removeLine(req.params.playerId ?? '', lineId);
  return removed ? json(200, { deleted: lineId }) : problem(404, 'line not found');
}
```

and add these registrations after the rate ones:

```ts
app.http('addLines', { methods: ['POST'], route: 'manage/accounts/lines', authLevel: 'anonymous', handler: addLines });
app.http('editLine', { methods: ['PATCH'], route: 'manage/accounts/{playerId}/lines/{lineId}', authLevel: 'anonymous', handler: editLine });
app.http('deleteLine', { methods: ['DELETE'], route: 'manage/accounts/{playerId}/lines/{lineId}', authLevel: 'anonymous', handler: deleteLine });
```

`routes/billing.ts` now imports `services/slotService.js`, so keep the rate tests from loading the real one: in `api/tests/routes/billing-rates.test.ts`, add below its `billingService.js` mock:

```ts
vi.mock('../../src/services/slotService.js', () => ({ loadPlayers: vi.fn() }));
```

- [ ] **Step 8: Run the route tests, then everything**

Run: `cd api && npx vitest run tests/routes/billing-lines.test.ts && npm test && npx tsc --noEmit`
Expected: PASS everywhere, and `tsc` prints nothing.

- [ ] **Step 9: Commit**

```bash
git add api/src/services/billingService.ts api/src/routes/billing.ts api/tests/services/billingService-lines.test.ts api/tests/routes/billing-lines.test.ts api/tests/routes/billing-rates.test.ts
git commit -m "feat: add, edit and delete account lines, with safe bulk retries" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 8: Balances and statements

**Files:**
- Modify: `api/src/routes/billing.ts`
- Test: `api/tests/routes/billing-accounts.test.ts`

**Interfaces:**
- Consumes: `billingStart`, `sessionCharges`, `statement`, `summaries` (Tasks 2–3); `loadPeriods`, `loadBillableSlots`, `loadLines` (Task 5); `allPlayerIds` (Task 7); `loadPlayers` (existing); `parseRange` (Task 1), `parsePage`, `pageOf`, `PAGE_SIZE` from `routes/history.ts`; `requirePlayer`.
- Produces: handlers `listAccounts`, `playerStatement`, `myAccount`.
  - `GET /api/manage/accounts` → `200 { billingStart: string | null, accounts: Array<{ playerId } & Totals> }`
  - `GET /api/manage/accounts/{playerId}` and `GET /api/me/account` (optional `from`, `to`, `page`) → `200 { billingStart, hours, sessionPence, itemPence, paymentPence, balancePence, noRateSessions, range: RangeTotals | null, page, pageCount, pageSize, total, lines: StatementLine[] }`

- [ ] **Step 1: Write the failing tests**

Create `api/tests/routes/billing-accounts.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HttpRequest } from '@azure/functions';
import type { AccountLine, BookingEntry, PlayerDoc, RatePeriod, SlotDoc } from '../../src/domain/types.js';

const { requireAdminMock, requirePlayerMock } = vi.hoisted(() => ({
  requireAdminMock: vi.fn(), requirePlayerMock: vi.fn(),
}));
vi.mock('../../src/infra/auth.js', () => ({ requireAdmin: requireAdminMock, requirePlayer: requirePlayerMock }));

const { FakeConflictExhausted } = vi.hoisted(() => ({ FakeConflictExhausted: class extends Error {} }));
vi.mock('../../src/infra/cosmos.js', () => ({ ConflictExhausted: FakeConflictExhausted, containers: {} }));

const { loadPeriodsMock, loadBillableSlotsMock, loadLinesMock, allPlayerIdsMock } = vi.hoisted(() => ({
  loadPeriodsMock: vi.fn(), loadBillableSlotsMock: vi.fn(), loadLinesMock: vi.fn(), allPlayerIdsMock: vi.fn(),
}));
vi.mock('../../src/services/billingService.js', () => ({
  loadPeriods: loadPeriodsMock, loadBillableSlots: loadBillableSlotsMock, loadLines: loadLinesMock,
  allPlayerIds: allPlayerIdsMock, changePeriods: vi.fn(), createLine: vi.fn(), updateLine: vi.fn(),
  removeLine: vi.fn(), hasAccountLines: vi.fn(),
}));

const { loadPlayersMock } = vi.hoisted(() => ({ loadPlayersMock: vi.fn() }));
vi.mock('../../src/services/slotService.js', () => ({ loadPlayers: loadPlayersMock }));

import { listAccounts, myAccount, playerStatement } from '../../src/routes/billing.js';

function player(id: string, over: Partial<PlayerDoc> = {}): PlayerDoc {
  return {
    id, email: `${id}@example.com`, name: id, rank: 10, categoryId: 'cat',
    status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z', ...over,
  };
}

function booking(playerId: string): BookingEntry {
  return {
    playerId, bookedAt: '2026-08-01T10:00:00.000Z', status: 'CONFIRMED',
    court: 1, pinned: false, withdrawnAt: null, removedBy: null,
  };
}

// Finished long before any run of this suite: the routes use the real clock.
const played: SlotDoc = {
  id: 's1', venueId: 'v', venueName: 'Hall',
  startsAt: '2026-09-05T17:00:00.000Z', endsAt: '2026-09-05T19:00:00.000Z',
  courtCount: 1, maxPerCourt: 5, minPerCourt: 4, status: 'COMPLETED',
  allocatedAt: null, courtsReleased: 0, bookings: [booking('p_bo'), booking('p_cy')],
};
const rate: RatePeriod = { id: 'rate_a', from: '2026-09-01', to: null, pencePerHour: 500, note: '' };

function line(over: Partial<AccountLine>): AccountLine {
  return {
    id: 'line_1', playerId: 'p_bo', kind: 'PAYMENT', date: '2026-09-06', amountPence: 400,
    label: null, method: 'CASH', note: '', batchId: null,
    createdBy: 'p_admin', createdAt: '2026-09-06T10:00:00.000Z', updatedBy: null, updatedAt: null, ...over,
  };
}

const get = (query = '', params: Record<string, string> = {}): HttpRequest =>
  ({ url: `http://localhost/api/x${query}`, params }) as unknown as HttpRequest;

beforeEach(() => {
  vi.resetAllMocks();
  requireAdminMock.mockResolvedValue({ player: player('p_admin', { isAdmin: true }) });
  loadPeriodsMock.mockResolvedValue([rate]);
  loadBillableSlotsMock.mockResolvedValue([played]);
  loadLinesMock.mockResolvedValue([line({})]);
  allPlayerIdsMock.mockResolvedValue(['p_bo', 'p_cy', 'p_di']);
  loadPlayersMock.mockImplementation(async (ids: string[]) =>
    new Map(ids.filter((id) => id !== 'p_ghost').map((id) => [id, player(id)])));
});

describe('listAccounts', () => {
  it('sums every member from one pass over the slots and every line', async () => {
    const res = await listAccounts(get());
    const body = res.jsonBody as { billingStart: string; accounts: Array<{ playerId: string; balancePence: number; hours: number }> };

    expect(body.billingStart).toBe('2026-09-01');
    expect(body.accounts.map((a) => [a.playerId, a.hours, a.balancePence]))
      .toEqual([['p_bo', 2, 600], ['p_cy', 2, 1000], ['p_di', 0, 0]]);
    expect(loadBillableSlotsMock).toHaveBeenCalledWith('2026-09-01', expect.any(Date));
  });

  it('reads no slots before any rate exists, and still counts the lines', async () => {
    loadPeriodsMock.mockResolvedValue([]);
    const body = (await listAccounts(get())).jsonBody as { billingStart: null; accounts: Array<{ playerId: string; hours: number; balancePence: number }> };

    expect(body.billingStart).toBeNull();
    expect(loadBillableSlotsMock).not.toHaveBeenCalled();
    expect(body.accounts[0]).toMatchObject({ playerId: 'p_bo', hours: 0, balancePence: -400 });
  });
});

describe('myAccount', () => {
  it('answers a deactivated member, with only their own sessions and lines', async () => {
    requirePlayerMock.mockResolvedValue({ player: player('p_bo', { status: 'DEACTIVATED' }) });

    const res = await myAccount(get());
    const body = res.jsonBody as { balancePence: number; lines: Array<{ type: string }>; total: number };

    expect(res.status).toBe(200);
    expect(loadBillableSlotsMock).toHaveBeenCalledWith('2026-09-01', expect.any(Date), 'p_bo');
    expect(loadLinesMock).toHaveBeenCalledWith('p_bo');
    // p_cy also played s1; only p_bo's session is on p_bo's statement.
    expect(body.lines.map((l) => l.type)).toEqual(['PAYMENT', 'SESSION']);
    expect(body.balancePence).toBe(600);
  });

  it('narrows the lines to a range, with range subtotals, and never the balance', async () => {
    requirePlayerMock.mockResolvedValue({ player: player('p_bo') });

    const body = (await myAccount(get('?from=2026-09-06&to=2026-09-30'))).jsonBody as {
      balancePence: number; range: { paymentPence: number; sessionPence: number }; lines: Array<{ type: string }>;
    };

    expect(body.lines.map((l) => l.type)).toEqual(['PAYMENT']);
    expect(body.range).toMatchObject({ paymentPence: 400, sessionPence: 0 });
    expect(body.balancePence).toBe(600);
  });

  it('accepts a range longer than 366 days, and refuses one bound on its own', async () => {
    requirePlayerMock.mockResolvedValue({ player: player('p_bo') });
    expect((await myAccount(get('?from=2020-01-01&to=2026-12-31'))).status).toBe(200);
    expect((await myAccount(get('?from=2026-09-01'))).status).toBe(400);
  });

  it('pages 25 lines at a time', async () => {
    requirePlayerMock.mockResolvedValue({ player: player('p_bo') });
    loadLinesMock.mockResolvedValue(Array.from({ length: 29 }, (_, i) => line({ id: `line_${String(i).padStart(2, '0')}` })));

    const body = (await myAccount(get('?page=2'))).jsonBody as { page: number; pageCount: number; pageSize: number; total: number; lines: unknown[] };

    expect(body).toMatchObject({ page: 2, pageCount: 2, pageSize: 25, total: 30 });
    expect(body.lines).toHaveLength(5);
  });

  it('passes the sign-in guard’s refusal straight back', async () => {
    requirePlayerMock.mockResolvedValue({ response: { status: 401, jsonBody: { error: 'sign in to continue' } } });
    expect((await myAccount(get())).status).toBe(401);
  });
});

describe('playerStatement', () => {
  it('gives an admin any member’s statement', async () => {
    const res = await playerStatement(get('', { playerId: 'p_cy' }));
    expect(res.status).toBe(200);
    expect(loadLinesMock).toHaveBeenCalledWith('p_cy');
  });

  it('answers 404 for a member who does not exist', async () => {
    expect((await playerStatement(get('', { playerId: 'p_ghost' }))).status).toBe(404);
  });

  it('passes a refusal from the admin guard straight back', async () => {
    requireAdminMock.mockResolvedValue({ response: { status: 403, jsonBody: { error: 'admin only' } } });
    expect((await playerStatement(get('', { playerId: 'p_cy' }))).status).toBe(403);
  });
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd api && npx vitest run tests/routes/billing-accounts.test.ts`
Expected: FAIL — `listAccounts is not a function`.

- [ ] **Step 3: Write the read routes**

In `api/src/routes/billing.ts`, change the auth import to

```ts
import { requireAdmin, requirePlayer } from '../infra/auth.js';
```

replace the domain and service imports with

```ts
import {
  BATCH_ID, billingStart, lineError, removePeriod, sessionCharges, statement, summaries, upsertPeriod,
  type PeriodInput, type PeriodsResult,
} from '../domain/billing.js';
import {
  allPlayerIds, changePeriods, createLine, loadBillableSlots, loadLines, loadPeriods, removeLine, updateLine,
} from '../services/billingService.js';
import { PAGE_SIZE, pageOf, parsePage, parseRange, type DateRange } from './history.js';
```

and add above the `app.http` registrations:

```ts
export async function listAccounts(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const now = new Date();
  const periods = await loadPeriods();
  const start = billingStart(periods);
  const [ids, slots, lines] = await Promise.all([
    allPlayerIds(),
    start === null ? Promise.resolve([]) : loadBillableSlots(start, now),
    loadLines(),
  ]);
  return json(200, { billingStart: start, accounts: summaries(ids, sessionCharges(slots, periods, now), lines) });
}

/**
 * One member's statement. Both bounds or neither, as history's routes take
 * them — but without history's 366-day cap, which bounds a query this route
 * runs regardless of the range (spec §5). No range means the whole account.
 */
async function statementFor(playerId: string, req: HttpRequest): Promise<HttpResponseInit> {
  const params = new URL(req.url).searchParams;
  const from = params.get('from');
  const to = params.get('to');
  let range: DateRange | null = null;
  if (from !== null || to !== null) {
    const parsed = parseRange(from, to, null, Number.POSITIVE_INFINITY);
    if ('error' in parsed) return problem(400, parsed.error);
    range = parsed.range;
  }
  const wanted = parsePage(params.get('page'));
  if ('error' in wanted) return problem(400, wanted.error);

  const now = new Date();
  const periods = await loadPeriods();
  const start = billingStart(periods);
  const [slots, lines] = await Promise.all([
    start === null ? Promise.resolve([]) : loadBillableSlots(start, now, playerId),
    loadLines(playerId),
  ]);
  // A slot comes back because this player is on it; its other players are not
  // this statement's business.
  const charges = sessionCharges(slots, periods, now).filter((c) => c.playerId === playerId);
  const result = statement(charges, lines, range);
  const { rows, page, pageCount, total } = pageOf(result.lines, wanted.page);

  return json(200, {
    billingStart: start,
    ...result.totals,
    range: result.range,
    page, pageCount, pageSize: PAGE_SIZE, total,
    lines: rows,
  });
}

export async function playerStatement(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const playerId = req.params.playerId ?? '';
  if (!(await loadPlayers([playerId])).has(playerId)) return problem(404, 'player not found');
  return statementFor(playerId, req);
}

/**
 * requirePlayer, not requireApproved: a deactivated member may still owe money
 * and must be able to see it (spec §5). It only ever reads the caller's own.
 */
export async function myAccount(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requirePlayer(req);
  if ('response' in auth) return auth.response;
  return statementFor(auth.player.id, req);
}
```

and add the registrations:

```ts
app.http('listAccounts', { methods: ['GET'], route: 'manage/accounts', authLevel: 'anonymous', handler: listAccounts });
app.http('playerStatement', { methods: ['GET'], route: 'manage/accounts/{playerId}', authLevel: 'anonymous', handler: playerStatement });
app.http('myAccount', { methods: ['GET'], route: 'me/account', authLevel: 'anonymous', handler: myAccount });
```

- [ ] **Step 4: Run the tests, then everything**

Run: `cd api && npx vitest run tests/routes/billing-accounts.test.ts && npm test && npx tsc --noEmit`
Expected: PASS everywhere, and `tsc` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add api/src/routes/billing.ts api/tests/routes/billing-accounts.test.ts
git commit -m "feat: balances for every member, and a statement for one" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 9: Free sessions

**Files:**
- Modify: `api/src/routes/admin-slots.ts` — `createSlot`, `editSlot`
- Modify: `api/src/routes/slots.ts` — `slotDetailFor`
- Test: `api/tests/routes/admin-slots-create.test.ts`, `api/tests/routes/admin-slots.test.ts`, `api/tests/routes/slot-detail-free.test.ts`

**Interfaces:**
- Consumes: `SlotDoc.free?: boolean` (Task 2).
- Produces: `POST /api/manage/slots` and `PATCH /api/manage/slots/{id}` accept `free: boolean` (anything else is `400 { error: 'free must be true or false' }`); new slots store `free: false` unless asked; the roster response (`slotDetailFor(..., includeRoster: true)`) carries `free: boolean`.

- [ ] **Step 1: Write the failing tests**

Append inside `describe('createSlot …')` in `api/tests/routes/admin-slots-create.test.ts`:

```ts
  it('stores free when asked, and false otherwise', async () => {
    const base = { venueId: 'v1', startsAt: '2026-10-01T18:00:00.000Z', endsAt: '2026-10-01T20:00:00.000Z' };
    await createSlot(req({ ...base, free: true }));
    await createSlot(req(base));
    expect(slotsItemsCreateMock.mock.calls.map((c) => (c[0] as { free: boolean }).free)).toEqual([true, false]);
  });

  it('refuses a free that is not true or false', async () => {
    const res = await createSlot(req({
      venueId: 'v1', startsAt: '2026-10-01T18:00:00.000Z', endsAt: '2026-10-01T20:00:00.000Z', free: 'yes',
    }));
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'free must be true or false' });
  });
```

Append inside `describe('editSlot …')` in `api/tests/routes/admin-slots.test.ts`:

```ts
  it('marks a finished slot free under If-Match, leaving its roster exactly as it was', async () => {
    const finished = slot([booking('p1', { court: 1 }), booking('p2', { court: 1 })], { status: 'COMPLETED' });
    readSlotMock.mockResolvedValue(finished);

    const res = await editSlot({ params: { id: 's1' }, json: async () => ({ free: true }) } as unknown as HttpRequest);

    expect(res.status).toBe(200);
    expect(writeSlotMock).toHaveBeenCalledWith({ ...finished, free: true }, 'etag-1');
  });

  it('refuses a free that is not true or false, writing nothing', async () => {
    readSlotMock.mockResolvedValue(slot([]));
    const res = await editSlot({ params: { id: 's1' }, json: async () => ({ free: 1 }) } as unknown as HttpRequest);
    expect(res.status).toBe(400);
    expect(writeSlotMock).not.toHaveBeenCalled();
  });
```

Create `api/tests/routes/slot-detail-free.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { slotDetailFor } from '../../src/routes/slots.js';
import type { PlayerDoc, SlotDoc } from '../../src/domain/types.js';

const admin: PlayerDoc = {
  id: 'p_admin', email: 'admin@example.com', name: 'Ada', rank: 6, categoryId: 'cat',
  status: 'APPROVED', isAdmin: true, createdAt: '2026-01-01T00:00:00.000Z',
};
const slot: SlotDoc = {
  id: 's1', venueId: 'v', venueName: 'Hall',
  startsAt: '2026-09-05T17:00:00.000Z', endsAt: '2026-09-05T19:00:00.000Z',
  courtCount: 1, maxPerCourt: 5, minPerCourt: 4, status: 'COMPLETED',
  allocatedAt: null, courtsReleased: 0, bookings: [],
};

describe('slotDetailFor — free', () => {
  it('tells the roster whether the session is free, and treats an old slot with no flag as charged', () => {
    expect(slotDetailFor({ ...slot, free: true }, admin, new Map(), true)).toMatchObject({ free: true });
    expect(slotDetailFor(slot, admin, new Map(), true)).toMatchObject({ free: false });
  });
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd api && npx vitest run tests/routes/admin-slots-create.test.ts tests/routes/admin-slots.test.ts tests/routes/slot-detail-free.test.ts`
Expected: FAIL — the stored `free` values are `[undefined, undefined]`, `'yes'` and `1` are accepted, and the roster has no `free`.

- [ ] **Step 3: Implement**

In `api/src/routes/admin-slots.ts`, in `createSlot`: add `free?: unknown;` to the body type, add after the `venueId, startsAt and endsAt are required` check

```ts
  if (body.free !== undefined && typeof body.free !== 'boolean') return problem(400, 'free must be true or false');
```

and add to the `slot` literal, after `bookings: [],`:

```ts
    free: body.free === true,
```

In `editSlot`: add `free?: unknown;` to the body type, add after `if (!body) return problem(400, 'nothing to change');`

```ts
  if (body.free !== undefined && typeof body.free !== 'boolean') return problem(400, 'free must be true or false');
```

and in the mutate's returned object, after the `endsAtIso` spread:

```ts
          ...(typeof body.free === 'boolean' ? { free: body.free } : {}),
```

In `api/src/routes/slots.ts`, in `slotDetailFor`'s roster branch, add after `...base,`:

```ts
    // editSlot never reconciles, so toggling this — even on a finished slot —
    // moves no courts and sends no email; it only re-prices the session.
    free: slot.free === true,
```

- [ ] **Step 4: Run the tests, then everything**

Run: `cd api && npx vitest run tests/routes/admin-slots-create.test.ts tests/routes/admin-slots.test.ts tests/routes/slot-detail-free.test.ts && npm test && npx tsc --noEmit`
Expected: PASS everywhere, and `tsc` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add api/src/routes/admin-slots.ts api/src/routes/slots.ts api/tests/routes/admin-slots-create.test.ts api/tests/routes/admin-slots.test.ts api/tests/routes/slot-detail-free.test.ts
git commit -m "feat: an admin can mark a session free, even after it has ended" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 10: A member with account lines cannot be deleted

**Files:**
- Modify: `api/src/routes/admin-players.ts` — `deletePlayer`
- Test: `api/tests/routes/admin-players-crud.test.ts`

**Interfaces:**
- Consumes: `hasAccountLines(playerId: string): Promise<boolean>` (Task 5).
- Produces: `DELETE /api/manage/players/{id}` answers `409 { error: 'this player has charges or payments on their account and deleting them would lose that record — deactivate them instead' }` for a member with any account line.

- [ ] **Step 1: Write the failing test**

In `api/tests/routes/admin-players-crud.test.ts`, add below the `playerService.js` mock:

```ts
const { hasAccountLinesMock } = vi.hoisted(() => ({ hasAccountLinesMock: vi.fn() }));
vi.mock('../../src/services/billingService.js', () => ({ hasAccountLines: hasAccountLinesMock }));
```

add to the top-level `beforeEach`:

```ts
  hasAccountLinesMock.mockResolvedValue(false);
```

and append inside `describe('deletePlayer', …)`:

```ts
  it('refuses to delete anyone with charges or payments on their account, even if they never booked', async () => {
    playerReadMock.mockResolvedValue({ resource: target });
    hasAccountLinesMock.mockResolvedValue(true);

    const res = await deletePlayer(del('p_gone'));

    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({
      error: 'this player has charges or payments on their account and deleting them would lose that record '
        + '— deactivate them instead',
    });
    expect(hasAccountLinesMock).toHaveBeenCalledWith('p_gone');
    expect(playerDeleteMock).not.toHaveBeenCalled();
  });
```

- [ ] **Step 2: Run it and watch it fail**

Run: `cd api && npx vitest run tests/routes/admin-players-crud.test.ts -t "charges or payments"`
Expected: FAIL — status `200`; the player is deleted.

- [ ] **Step 3: Add the guard**

In `api/src/routes/admin-players.ts`, add to the imports:

```ts
import { hasAccountLines } from '../services/billingService.js';
```

and in `deletePlayer`, directly after the `if (slots > 0) { … }` block:

```ts
  // A registration fee can land on someone who never booked, so bookings alone
  // cannot tell whether deleting a member would erase money owed or paid.
  if (await hasAccountLines(target.id)) {
    return problem(409,
      'this player has charges or payments on their account and deleting them would lose that record '
      + '— deactivate them instead');
  }
```

Also extend the comment above `deletePlayer` — after "their name is what makes the club's history readable, and deleting them would leave those rows showing a raw id for ever." add: "The same goes for anyone with a charge or payment on their account."

- [ ] **Step 4: Run the tests, then everything**

Run: `cd api && npx vitest run tests/routes/admin-players-crud.test.ts && npm test && npx tsc --noEmit`
Expected: PASS everywhere, and `tsc` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add api/src/routes/admin-players.ts api/tests/routes/admin-players-crud.test.ts
git commit -m "feat: refuse to delete a member whose account has any line on it" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 11: The player's Account page

**Files:**
- Create: `web/money.js`, `web/pages/statement.js`, `web/pages/account.js`
- Modify: `web/app.js`, `web/pages/sign-in.js`, `web/style.css`

**Interfaces:**
- Consumes: `GET /api/me/account` (Task 8); `get`, `ApiError` from `/api.js`; `el` from `/app.js`; `icon` from `/icons.js`; `day` from `/pages/history.js`.
- Produces:
  - `web/money.js`: `pounds(pence) → '£12.50' | '−£10.00'`; `parsePounds(text) → number | null`; `hoursText(hours) → '1.5 h'`; `METHOD_TEXT`; `balanceWords(pence)`; `balanceClass(pence) → 'amount-owed' | 'amount-credit' | ''`; `newBatchId() → 'batch_<uuid>'`.
  - `web/pages/statement.js`: `statementView({ url, actions?, onTotals? }) → { nodes, load, reload }` — `url(query)` returns the API path for `query` (`?page=…[&from=…&to=…]`); `actions(line)` returns the nodes for an item or payment row's last cell; `onTotals(answer)` receives each accepted response.
  - `web/pages/account.js`: `accountPage()`.

- [ ] **Step 1: Write the money helpers**

Create `web/money.js`:

```js
/**
 * Money and hours as the screens show them. The API speaks whole pence (spec
 * B7); this is the only place pence become pounds, and pounds pence.
 */
export function pounds(pence) {
  const sign = pence < 0 ? '−' : '';
  return `${sign}£${(Math.abs(pence) / 100).toFixed(2)}`;
}

/**
 * '12', '12.5' and '£12.50' → 1250. Anything else — '12,50', '1,200',
 * '12.505', '' — → null, so the form can say so before anything is sent.
 */
export function parsePounds(text) {
  const match = /^£?(\d+)(?:\.(\d{1,2}))?$/.exec(String(text).trim());
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

/** At most two decimal places, without trailing zeros: '1.5 h', '12 h'. */
export const hoursText = (hours) => `${Number(hours.toFixed(2))} h`;

export const METHOD_TEXT = {
  CASH: 'Cash',
  BANK_TRANSFER: 'Bank transfer',
  CARD: 'Card',
  OTHER: 'Other',
};

export function balanceWords(pence) {
  if (pence > 0) return `You owe ${pounds(pence)}`;
  if (pence < 0) return `You are ${pounds(-pence)} in credit`;
  return 'All paid up';
}

/** Owed reads red, credit green, nothing plain. */
export const balanceClass = (pence) => (pence > 0 ? 'amount-owed' : pence < 0 ? 'amount-credit' : '');

/**
 * A fresh id for one bulk submission. The screen keeps it only to resend that
 * same submission after a failure — never for a different one (spec §3.2).
 */
export const newBatchId = () => `batch_${crypto.randomUUID()}`;
```

- [ ] **Step 2: Write the shared statement view**

Create `web/pages/statement.js`:

```js
import { get, ApiError } from '/api.js';
import { el } from '/app.js';
import { icon } from '/icons.js';
import { day } from '/pages/history.js';
import { balanceClass, hoursText, METHOD_TEXT, pounds } from '/money.js';

const PRICING_TEXT = { FREE: 'Free session', NO_RATE: 'No rate set' };

const field = (label, control) =>
  el('label', { class: 'field' }, icon('calendar'), el('span', { class: 'field-label' }, label), control);

/** What a line is, in words, with its detail underneath. */
function description(line) {
  const note = line.note ? el('span', { class: 'statement-note' }, line.note) : null;
  if (line.type === 'SESSION') {
    const how = line.pricing === 'RATE' ? `${pounds(line.pencePerHour)} an hour` : PRICING_TEXT[line.pricing];
    return el('span', {}, `Session · ${line.venueName}`, el('span', { class: 'statement-note' }, how));
  }
  if (line.type === 'ITEM') return el('span', {}, line.label, note);
  return el('span', {}, `Payment · ${METHOD_TEXT[line.method] ?? line.method}`, note);
}

/** The amount as it moves the balance: a payment takes it down, so it reads as minus. */
const signed = (line) => (line.type === 'PAYMENT' ? -line.amountPence : line.amountPence);

// A statement line's date is a calendar date; noon UTC keeps `day` on it in London.
const lineDay = (date) => day(`${date}T12:00:00.000Z`);

/**
 * A paged statement with From/To dates and the totals above it, shared by the
 * player's Account page and the member popup's Account tab so the two cannot
 * drift. Both dates empty is the whole account; one date on its own asks for
 * the other rather than guessing (the API refuses it too).
 */
export function statementView({ url, actions, onTotals }) {
  const from = el('input', { type: 'date' });
  const to = el('input', { type: 'date' });
  const message = el('p', { class: 'muted' }, '');
  const summary = el('div', { class: 'summary' });
  const body = el('div', {}, el('p', { class: 'muted' }, 'Loading…'));

  let page = 1;
  let seq = 0;

  const step = (label, iconName, delta) => {
    const button = el('button', { type: 'button', title: label, 'aria-label': label }, icon(iconName));
    button.addEventListener('click', () => { page += delta; load(); });
    return button;
  };
  const prev = step('Previous page', 'chevronLeft', -1);
  const next = step('Next page', 'chevronRight', +1);
  const counter = el('span', { class: 'pagelabel' });
  const pager = el('div', { class: 'pager' }, prev, counter, next);
  pager.hidden = true;

  const tile = (label, value, cls = '') => el('div', { class: `tile ${cls}` },
    el('span', { class: 'tile-value' }, value),
    el('span', { class: 'tile-label' }, el('span', {}, label)));

  const table = (lines) => el('table', {},
    el('thead', {}, el('tr', {},
      el('th', {}, 'Date'), el('th', {}, 'What'), el('th', {}, 'Hours'), el('th', {}, 'Amount'),
      actions ? el('th', {}, '') : null)),
    el('tbody', {}, lines.map((line) => el('tr', {},
      el('td', {}, lineDay(line.date)),
      el('td', {}, description(line)),
      el('td', {}, line.type === 'SESSION' ? hoursText(line.hours) : ''),
      el('td', { class: balanceClass(signed(line)) }, pounds(signed(line))),
      actions ? el('td', {}, ...(line.type === 'SESSION' ? [] : actions(line))) : null))));

  async function load() {
    const mine = ++seq;
    message.className = 'muted';
    message.textContent = '';
    const range = from.value && to.value ? `&from=${from.value}&to=${to.value}` : '';
    try {
      const answer = await get(url(`?page=${page}${range}`));
      if (mine !== seq) return; // a newer request has been issued; its answer wins
      page = answer.page;
      // With a range, the tiles under the balance describe the range alone.
      const part = answer.range ?? answer;
      summary.replaceChildren(
        tile('Balance', pounds(answer.balancePence), balanceClass(answer.balancePence)),
        tile(answer.range ? 'Hours in range' : 'Hours played', hoursText(part.hours)),
        tile('Sessions', pounds(part.sessionPence)),
        tile('Items', pounds(part.itemPence)),
        tile('Paid', pounds(part.paymentPence)));
      body.replaceChildren(answer.lines.length === 0
        ? el('p', { class: 'muted' }, answer.range ? 'Nothing in this date range.' : 'Nothing on this account yet.')
        : table(answer.lines));
      counter.textContent = `Page ${answer.page} of ${answer.pageCount} · ${answer.total} line${answer.total === 1 ? '' : 's'}`;
      prev.disabled = answer.page <= 1;
      next.disabled = answer.page >= answer.pageCount;
      pager.hidden = answer.total === 0;
      prev.hidden = next.hidden = answer.pageCount <= 1;
      onTotals?.(answer);
    } catch (e) {
      if (mine !== seq) return;
      message.className = 'error';
      message.textContent = e instanceof ApiError ? e.detail : String(e);
    }
  }

  // A new range is a new list, so it starts at its first page.
  const reload = () => { page = 1; return load(); };
  const onDates = () => {
    if (Boolean(from.value) !== Boolean(to.value)) {
      message.className = 'muted';
      message.textContent = 'Choose both dates, or clear both for the whole account.';
      return;
    }
    reload();
  };
  from.addEventListener('change', onDates);
  to.addEventListener('change', onDates);

  return {
    nodes: [el('div', { class: 'filters' }, field('From', from), field('To', to)), message, summary, body, pager],
    load,
    reload,
  };
}
```

- [ ] **Step 3: Write the Account page**

Create `web/pages/account.js`:

```js
import { el } from '/app.js';
import { icon } from '/icons.js';
import { balanceWords } from '/money.js';
import { statementView } from '/pages/statement.js';

export async function accountPage() {
  const balance = el('p', { class: 'balance-line' }, '');
  const view = statementView({
    url: (query) => `/me/account${query}`,
    onTotals: (answer) => { balance.textContent = balanceWords(answer.balancePence); },
  });
  await view.load();

  return el('div', { class: 'panel' },
    el('h2', { class: 'h-icon' }, icon('clock'), el('span', {}, 'Your account')),
    balance,
    el('p', { class: 'muted' },
      'The sessions you played, at the hourly rate on the day, plus any items, less what you have paid.'),
    ...view.nodes);
}
```

- [ ] **Step 4: Route to it — before the status gate — and link to it**

In `web/app.js`, in `drawNav`, add after the History link:

```js
    el('a', { href: '/account', onclick: linkTo('/account') }, icon('clock'), el('span', {}, 'Account')),
```

and in `renderRoute`, insert directly above `if (me.status !== 'APPROVED') {`:

```js
  // Ahead of the status gate, deliberately: a deactivated member may still owe
  // money, and this is the one page they must be able to reach (spec §6.5).
  if (path === '/account') {
    const { accountPage } = await import('/pages/account.js');
    return render(await accountPage());
  }
```

In `web/pages/sign-in.js`, change the last line of `statusPage` to:

```js
  return el('div', { class: 'card' }, el('h2', {}, `Hello, ${me.name}`), el('p', {}, text),
    el('p', {}, el('a', { href: '/account' }, 'See your account and payments')));
```

- [ ] **Step 5: Style it**

Append to `web/style.css`:

```css
/* ---------- billing ---------- */

/* Money coloured by what it does to the balance: owed red, credit green. */
.amount-owed   { color: var(--danger); }
.amount-credit { color: var(--ok); }
.tile.amount-owed   .tile-value { color: var(--danger); }
.tile.amount-credit .tile-value { color: var(--ok); }

/* A statement line's detail — the rate used, or the note — under its name. */
.statement-note {
  display: block;
  font-size: 0.82rem;
  color: var(--text-dim);
}

.balance-line {
  font-size: 1.25rem;
  font-weight: 650;
  margin: 0.25rem 0 0.75rem;
}
```

- [ ] **Step 6: Check the scripts parse**

Run (from the repo root, in Git Bash):

```bash
mkdir -p "${TMPDIR:-/tmp}/billing-check" && for f in web/money.js web/pages/statement.js web/pages/account.js web/app.js web/pages/sign-in.js; do cp "$f" "${TMPDIR:-/tmp}/billing-check/$(basename "$f" .js).mjs" && node --check "${TMPDIR:-/tmp}/billing-check/$(basename "$f" .js).mjs" && echo "ok $f"; done
```

Expected: five `ok` lines.

- [ ] **Step 7: Check it in the browser**

Bring the demo up on this branch (README "Run the demo locally"): `cd api && npm run provision` once (it now creates `settings` and `accountLines`), then `npm run build` and restart `func start --port 7071`; the SWA proxy serves `web/` as it is.

The amounts below assume a freshly seeded demo (README → Troubleshooting → the full reset, then `npm run seed`). On a demo with other history, every finished session a player *Played* since 1 January 2026 adds £5 an hour to what is shown — check the rows add up rather than expecting these exact figures.

1. Sign in as `admin@example.com`. In the browser console run:
   ```js
   await fetch('/api/manage/rates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: '2026-01-01', to: null, pencePerHour: 500, note: 'Demo' }) }).then((r) => r.json())
   ```
   Expected: `{ periods: [ { id: 'rate_…', from: '2026-01-01', … } ] }`.
2. Sign in as `bo@example.com` and click **Account** in the nav. Expected: *You owe £10.00* (the seeded slot six days ago, two hours at £5); tiles *Balance £10.00*, *Hours played 2 h*, *Sessions £10.00*; one row *Session · Riverside Sports Hall* / *£5.00 an hour* / *2 h* / *£10.00*.
3. Set **From** only. Expected: *Choose both dates, or clear both for the whole account.* and no reload. Set **To** as well, to a range that excludes the session. Expected: *Nothing in this date range.*, the Balance tile still *£10.00*, *Hours in range 0 h*.
4. As admin, deactivate Ivo (**Admin → Members → Edit → Deactivate**), then sign in as `ivo@example.com`. Expected: the status page with **See your account and payments**; following it shows Ivo's Account page (*All paid up*) rather than the status page again.
5. Reactivate Ivo afterwards (**Reactivate**, rank 60, Intermediate).

- [ ] **Step 8: Commit**

```bash
git add web/money.js web/pages/statement.js web/pages/account.js web/app.js web/pages/sign-in.js web/style.css
git commit -m "feat: a player's Account page, reachable whatever their status" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 12: Members — Hours, Due, and the Account tab

**Files:**
- Modify: `web/pages/admin-players.js`

**Interfaces:**
- Consumes: `GET /api/manage/accounts`, `GET /api/manage/accounts/{playerId}`, `POST /api/manage/accounts/lines`, `PATCH|DELETE /api/manage/accounts/{playerId}/lines/{lineId}` (Tasks 7–8); `statementView` and the `web/money.js` helpers (Task 11); `patch` from `/api.js` (existing).
- Produces: two new columns on the Members list and a third popup tab, *Account*.

- [ ] **Step 1: Imports**

In `web/pages/admin-players.js`, replace the first line with

```js
import { get, post, patch, del, ApiError } from '/api.js';
```

and add below the `/pages/history.js` import:

```js
import { balanceClass, hoursText, METHOD_TEXT, parsePounds, pounds } from '/money.js';
import { statementView } from '/pages/statement.js';
```

- [ ] **Step 2: The Account tab's view and forms**

Add this function directly above `function playerModal(`:

```js
/**
 * One member's account inside their popup: the statement, plus the forms that
 * add an item, record a payment, or change either. A form replaces the tab's
 * body in the same popup; Cancel and Save both come back to the statement.
 */
function accountView(player, { dialog, tabs, reopen, onChanged }) {
  const base = `/manage/accounts/${encodeURIComponent(player.id)}`;
  const lineUrl = (line) => `${base}/lines/${encodeURIComponent(line.id)}`;

  const view = statementView({
    url: (query) => `${base}${query}`,
    actions: (line) => [
      el('button', { type: 'button', class: 'row-action', onclick: () => lineForm(line.type, line) },
        icon('edit'), el('span', {}, 'Edit')),
      el('button', { type: 'button', class: 'row-action', onclick: () => removeLine(line) },
        icon('trash'), el('span', {}, 'Delete')),
    ],
  });
  view.load();

  async function removeLine(line) {
    const what = line.type === 'ITEM' ? `“${line.label}”` : `the ${pounds(line.amountPence)} payment`;
    const sure = await confirmModal('Delete this line?',
      `${what} is removed from ${player.name}'s account for good, and their balance changes with it.`, 'Delete');
    if (!sure) return;
    try {
      await del(lineUrl(line));
      toast('Line deleted.', 'success');
      onChanged();
      view.load();
    } catch (e) {
      toast(failed(e), 'error');
    }
  }

  function lineForm(kind, existing = null) {
    const isPayment = kind === 'PAYMENT';
    const message = el('p', { class: 'muted' }, '');
    const date = el('input', { type: 'date', value: existing?.date ?? isoDay(new Date()) });
    const amount = el('input', {
      type: 'text', inputmode: 'decimal', placeholder: '12.50',
      value: existing ? (Math.abs(existing.amountPence) / 100).toFixed(2) : '',
    });
    const sign = el('select', {},
      el('option', { value: '1' }, 'Charge'),
      el('option', { value: '-1', ...(existing && existing.amountPence < 0 ? { selected: '' } : {}) }, 'Credit'));
    const label = el('input', { type: 'text', maxlength: '80', value: existing?.label ?? '' });
    const method = el('select', {}, ...Object.entries(METHOD_TEXT).map(([value, text]) =>
      el('option', { value, ...(existing?.method === value ? { selected: '' } : {}) }, text)));
    const note = el('input', { type: 'text', maxlength: '500', value: existing?.note ?? '' });

    const save = async () => {
      const pence = parsePounds(amount.value);
      if (pence === null) {
        message.className = 'error';
        message.textContent = 'Enter the amount in pounds, like 12 or 12.50.';
        return;
      }
      const fields = isPayment
        ? { date: date.value, amountPence: pence, method: method.value, note: note.value }
        : { date: date.value, amountPence: pence * Number(sign.value), label: label.value, note: note.value };
      try {
        if (existing) await patch(lineUrl(existing), fields);
        else if (isPayment) await post('/manage/accounts/lines', { kind: 'PAYMENT', playerId: player.id, ...fields });
        else await post('/manage/accounts/lines', { kind: 'ITEM', playerIds: [player.id], ...fields });
        toast(existing ? 'Saved.' : isPayment ? 'Payment recorded.' : 'Item added.', 'success');
        onChanged();
        reopen();
      } catch (e) {
        message.className = 'error';
        message.textContent = failed(e);
      }
    };

    const title = existing
      ? (isPayment ? 'Edit payment' : 'Edit item')
      : (isPayment ? 'Record a payment' : 'Add an item');
    const fields = isPayment
      ? [field('Date received', date), field('Amount (£)', amount), field('How it was paid', method)]
      : [field('Label', label), field('Amount (£)', amount), field('Charge or credit', sign), field('Date', date)];

    dialog.setBody(tabs('account'),
      el('h3', {}, title),
      el('div', { class: 'form-grid' }, ...fields, field('Note', note)),
      el('div', { class: 'modal-actions' },
        el('button', { type: 'button', onclick: reopen }, 'Cancel'),
        el('button', { type: 'button', onclick: save }, icon('checkCircle'),
          el('span', {}, existing ? 'Save changes' : isPayment ? 'Record payment' : 'Add item'))),
      message);
  }

  return [
    el('div', { class: 'modal-actions' },
      el('button', { type: 'button', onclick: () => lineForm('ITEM') },
        icon('plusCircle'), el('span', {}, 'Add item')),
      el('button', { type: 'button', onclick: () => lineForm('PAYMENT') },
        icon('checkCircle'), el('span', {}, 'Record payment'))),
    el('div', { class: 'modal-scroll' }, ...view.nodes),
  ];
}
```

- [ ] **Step 3: Three tabs instead of two**

In `playerModal`, replace

```js
  const showDetails = () => dialog.setBody(
    isNew ? null : tabs(false), ...details());
  const showHistory = () => dialog.setBody(
    tabs(true), ...historyView(player, message), message);

  function tabs(onHistory) {
    return el('div', { class: 'tabs' },
      tab('Details', 'users', !onHistory, showDetails),
      tab('Playing history', 'history', onHistory, showHistory));
  }
```

with

```js
  const showDetails = () => dialog.setBody(
    isNew ? null : tabs('details'), ...details());
  const showHistory = () => dialog.setBody(
    tabs('history'), ...historyView(player, message), message);
  // The Account tab stays open after a change, so the list behind is refreshed
  // without closing the popup.
  const showAccount = () => dialog.setBody(
    tabs('account'), ...accountView(player, { dialog, tabs, reopen: showAccount, onChanged }));

  // Only a member who already exists has tabs at all (showDetails, above).
  function tabs(active) {
    return el('div', { class: 'tabs' },
      tab('Details', 'users', active === 'details', showDetails),
      tab('Playing history', 'history', active === 'history', showHistory),
      tab('Account', 'clock', active === 'account', showAccount));
  }
```

and in the Delete confirmation's text, replace

```js
          + 'Anyone who has already booked cannot be deleted — deactivate them instead.',
```

with

```js
          + 'Anyone who has already booked, or has anything on their account, cannot be deleted '
          + '— deactivate them instead.',
```

- [ ] **Step 4: Hours and Due on the list**

In `playersPage`, replace

```js
  const [playerRes, categoryRes] = await Promise.all([
    get('/manage/players'), get('/manage/categories'),
  ]);
  let players = playerRes.players;
```

with

```js
  const [playerRes, categoryRes, accountRes] = await Promise.all([
    get('/manage/players'), get('/manage/categories'), get('/manage/accounts'),
  ]);
  let players = playerRes.players;
  // One pass over the slots answers every row's Hours and Due (spec §6.1).
  let accounts = new Map(accountRes.accounts.map((a) => [a.playerId, a]));
  let billingStart = accountRes.billingStart;
```

replace `refresh` with

```js
  const refresh = async () => {
    const [p, a] = await Promise.all([get('/manage/players'), get('/manage/accounts')]);
    players = p.players;
    accounts = new Map(a.accounts.map((row) => [row.playerId, row]));
    billingStart = a.billingStart;
    draw();
  };
```

add two cells to `row`, between the Status cell and the Edit button's cell:

```js
    // Hours wait for a rate; Due never does, since items and payments make it
    // up before any rate is set.
    el('td', {}, billingStart === null ? '—' : hoursText(accounts.get(p.id)?.hours ?? 0)),
    el('td', { class: balanceClass(accounts.get(p.id)?.balancePence ?? 0) },
      pounds(accounts.get(p.id)?.balancePence ?? 0)),
```

add the two headings between `el('th', {}, 'Status')` and the last empty heading:

```js
      el('th', {}, 'Hours'), el('th', {}, 'Due'),
```

and add a hint after `empty,` in the returned section:

```js
    billingStart === null
      ? el('p', { class: 'muted' }, 'Hours are counted once an hourly rate is set — Admin → Rates & fees.')
      : null,
```

- [ ] **Step 5: Check the script parses**

Run (from the repo root, in Git Bash):

```bash
mkdir -p "${TMPDIR:-/tmp}/billing-check" && cp web/pages/admin-players.js "${TMPDIR:-/tmp}/billing-check/admin-players.mjs" && node --check "${TMPDIR:-/tmp}/billing-check/admin-players.mjs" && echo ok
```

Expected: `ok`.

- [ ] **Step 6: Check it in the browser**

With the demo running and the rate from Task 11 in place, signed in as admin, **Admin → Members** (amounts assume a freshly seeded demo, as in Task 11):

1. Expected: *Hours* and *Due* columns. Bo, Cleo and Dev read *2 h* and *£10.00* in red; everyone else *0 h* and *£0.00*.
2. **Edit** Bo → **Account**. Expected: the balance tiles and one session row, with no Edit/Delete on it.
3. **Add item**: label *Club t-shirt*, amount *15*, Charge. Expected: back on the statement with the item on top; Balance *£25.00*; behind the popup, Bo's Due now *£25.00*.
4. **Record payment**: amount *£20*, Cash. Expected: Balance *£5.00*; the payment row reads *−£20.00* in green, *Payment · Cash*.
5. **Add item** with amount *12,50*. Expected: *Enter the amount in pounds, like 12 or 12.50.* and nothing sent.
6. **Edit** the payment to *25*. Expected: Balance *£0.00*. **Delete** the t-shirt, confirming. Expected: Balance *−£15.00* in green and Due *−£15.00*. Delete the payment too, so Bo is back to *£10.00*.
7. **Add member** *Test Fee* (any new address, rank 99), add an item to them, then **Delete** them. Expected: refused — *this player has charges or payments on their account and deleting them would lose that record — deactivate them instead*. Delete the item, then delete the member: it succeeds.

- [ ] **Step 7: Commit**

```bash
git add web/pages/admin-players.js
git commit -m "feat: Hours and Due on Members, and an Account tab for each member" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 13: Rates & fees

**Files:**
- Create: `web/pages/admin-rates.js`
- Modify: `web/pages/admin.js`, `web/style.css`

**Interfaces:**
- Consumes: `GET|POST /api/manage/rates`, `DELETE /api/manage/rates/{id}` (Task 6); `POST /api/manage/accounts/lines` (Task 7); `newBatchId`, `parsePounds`, `pounds` (Task 11); `modal`, `confirmModal` from `/modal.js`; `day`, `isoDay` from `/pages/history.js`.
- Produces: `ratesPage(reload)` in `web/pages/admin-rates.js`, on the admin bar as *Rates & fees* at `/admin/rates`.

- [ ] **Step 1: Write the page**

Create `web/pages/admin-rates.js`:

```js
import { get, post, del, ApiError } from '/api.js';
import { el } from '/app.js';
import { icon } from '/icons.js';
import { toast } from '/toast.js';
import { modal, confirmModal } from '/modal.js';
import { day, isoDay } from '/pages/history.js';
import { newBatchId, parsePounds, pounds } from '/money.js';

const failed = (e) => (e instanceof ApiError ? e.detail : String(e));

const field = (label, control) =>
  el('label', { class: 'form-field' }, el('span', { class: 'form-label' }, label), control);

const dateText = (date) => day(`${date}T12:00:00.000Z`);

function periodForm(existing, reload) {
  const dialog = modal(existing ? 'Edit rate' : 'Add a rate');
  const message = el('p', { class: 'muted' }, '');
  const from = el('input', { type: 'date', value: existing?.from ?? isoDay(new Date()) });
  const to = el('input', { type: 'date', value: existing?.to ?? '' });
  const rate = el('input', {
    type: 'text', inputmode: 'decimal', placeholder: '5.00',
    value: existing ? (existing.pencePerHour / 100).toFixed(2) : '',
  });
  const note = el('input', { type: 'text', maxlength: '500', value: existing?.note ?? '' });
  const fail = (e) => { message.className = 'error'; message.textContent = failed(e); };

  const save = async () => {
    const pence = parsePounds(rate.value);
    if (pence === null) {
      message.className = 'error';
      message.textContent = 'Enter the hourly rate in pounds, like 5 or 5.50.';
      return;
    }
    try {
      await post('/manage/rates', {
        ...(existing ? { id: existing.id } : {}),
        from: from.value, to: to.value || null, pencePerHour: pence, note: note.value,
      });
      toast('Rate saved.', 'success');
      dialog.close();
      reload();
    } catch (e) { fail(e); }
  };

  const actions = [el('button', { type: 'button', onclick: save },
    icon('checkCircle'), el('span', {}, existing ? 'Save changes' : 'Add rate'))];
  if (existing) {
    actions.push(el('button', {
      type: 'button', class: 'danger',
      onclick: async () => {
        const span = existing.to ? `${dateText(existing.from)} to ${dateText(existing.to)}` : `${dateText(existing.from)} onwards`;
        const sure = await confirmModal('Delete this rate?',
          `Sessions from ${span} will show “No rate set” and cost nothing until another rate covers them.`, 'Delete');
        if (!sure) return;
        try {
          await del(`/manage/rates/${encodeURIComponent(existing.id)}`);
          toast('Rate deleted.', 'success');
          dialog.close();
          reload();
        } catch (e) { fail(e); }
      },
    }, icon('trash'), el('span', {}, 'Delete')));
  }

  dialog.setBody(
    el('div', { class: 'form-grid' },
      field('From', from), field('To (empty for no end)', to), field('£ per hour', rate), field('Note', note)),
    el('div', { class: 'modal-actions' }, ...actions),
    message);
}

/**
 * One item for several members. Each gets their own line (spec B8), all under
 * one batch id. After a failure that may have written part of the batch, the
 * same submission is kept and resent as it was, so the retry completes the
 * batch and never duplicates it (spec §7.3).
 */
function bulkItemCard(members) {
  const message = el('p', { class: 'muted' }, '');
  const label = el('input', { type: 'text', maxlength: '80', placeholder: 'Competition fee' });
  const amount = el('input', { type: 'text', inputmode: 'decimal', placeholder: '12.50' });
  const sign = el('select', {}, el('option', { value: '1' }, 'Charge'), el('option', { value: '-1' }, 'Credit'));
  const date = el('input', { type: 'date', value: isoDay(new Date()) });
  const note = el('input', { type: 'text', maxlength: '500' });
  const search = el('input', { type: 'search', placeholder: 'Search members' });

  const choices = members.map((member) => {
    const box = el('input', { type: 'checkbox' });
    const row = el('label', { class: 'checklist-row' }, box,
      el('span', {}, member.name), el('span', { class: 'cell-dim' }, member.email));
    return { member, box, row };
  });
  const count = el('span', { class: 'muted' }, '0 selected');
  const recount = () => { count.textContent = `${choices.filter((c) => c.box.checked).length} selected`; };

  search.addEventListener('input', () => {
    const term = search.value.trim().toLowerCase();
    for (const { member, row } of choices) {
      row.hidden = term !== '' && !member.name.toLowerCase().includes(term) && !member.email.toLowerCase().includes(term);
    }
  });
  const list = el('div', { class: 'checklist' }, ...choices.map((c) => c.row));
  list.addEventListener('change', recount);

  const selectShown = () => { for (const c of choices) if (!c.row.hidden) c.box.checked = true; recount(); };
  const clear = () => { for (const c of choices) c.box.checked = false; recount(); };

  let batchId = newBatchId();
  let pending = null;

  const submit = async () => {
    let body = pending;
    if (body === null) {
      const pence = parsePounds(amount.value);
      const playerIds = choices.filter((c) => c.box.checked).map((c) => c.member.id);
      message.className = 'error';
      if (pence === null) { message.textContent = 'Enter the amount in pounds, like 12 or 12.50.'; return; }
      if (playerIds.length === 0) { message.textContent = 'Tick at least one member.'; return; }
      body = {
        kind: 'ITEM', playerIds, batchId, date: date.value,
        amountPence: pence * Number(sign.value), label: label.value, note: note.value,
      };
    }
    try {
      const { created, alreadyPresent } = await post('/manage/accounts/lines', body);
      const n = created.length + alreadyPresent.length;
      toast(`${body.label.trim()} added to ${n} member${n === 1 ? '' : 's'}.`, 'success');
      message.className = 'muted';
      message.textContent = '';
      pending = null;
      batchId = newBatchId(); // the next submission is a new batch
      label.value = '';
      amount.value = '';
      note.value = '';
      clear();
    } catch (e) {
      // A 4xx is a mistake in the form, refused before anything was written:
      // fix it and send again. Anything else may have written part of the batch,
      // so keep this exact submission to resend.
      pending = e instanceof ApiError && e.status >= 400 && e.status < 500 ? null : body;
      message.className = 'error';
      message.textContent = pending
        ? `${failed(e)} — press Add again to finish this same batch.`
        : failed(e);
    }
  };

  return el('section', { class: 'card' },
    el('h2', { class: 'h-icon' }, icon('plusCircle'), el('span', {}, 'Add an item to several members')),
    el('p', { class: 'muted' }, 'Each member gets their own line, which can then be edited or deleted on its own.'),
    el('div', { class: 'form-grid' },
      field('Label', label), field('Amount (£)', amount), field('Charge or credit', sign),
      field('Date', date), field('Note', note)),
    el('div', { class: 'filters' },
      el('label', { class: 'field' }, icon('search'), search),
      el('button', { type: 'button', onclick: selectShown }, 'Select all shown'),
      el('button', { type: 'button', onclick: clear }, 'Clear'),
      count),
    list,
    el('div', { class: 'modal-actions' },
      el('button', { type: 'button', onclick: submit }, icon('plusCircle'), el('span', {}, 'Add to selected members'))),
    message);
}

export async function ratesPage(reload) {
  const [{ periods }, { players }] = await Promise.all([get('/manage/rates'), get('/manage/players')]);
  const members = players.filter((p) => p.status === 'APPROVED').sort((a, b) => a.name.localeCompare(b.name));

  const rates = el('section', { class: 'card' },
    el('div', { class: 'card-head' },
      el('h2', { class: 'h-icon' }, icon('tag'), el('span', {}, 'Hourly rates')),
      el('button', { type: 'button', onclick: () => periodForm(null, reload) },
        icon('plusCircle'), el('span', {}, 'Add rate'))),
    el('p', { class: 'muted' },
      'Each session is charged at the rate whose dates contain it. Changing a rate re-prices every session '
      + 'in its dates, paid for or not.'),
    periods.length === 0
      ? el('p', { class: 'muted' }, 'No rates yet — until there is one, no session is charged.')
      : el('table', {},
        el('thead', {}, el('tr', {},
          el('th', {}, 'From'), el('th', {}, 'To'), el('th', {}, '£ per hour'), el('th', {}, 'Note'), el('th', {}, ''))),
        el('tbody', {}, periods.map((p) => el('tr', {},
          el('td', {}, dateText(p.from)),
          el('td', {}, p.to ? dateText(p.to) : 'No end'),
          el('td', {}, pounds(p.pencePerHour)),
          el('td', { class: 'cell-dim' }, p.note || '—'),
          el('td', {}, el('button', { type: 'button', class: 'row-action', onclick: () => periodForm(p, reload) },
            icon('edit'), el('span', {}, 'Edit'))))))));

  return el('div', {}, rates, bulkItemCard(members));
}
```

- [ ] **Step 2: Put it on the admin bar**

In `web/pages/admin.js`, add to `SECTIONS` after the *Venues & categories* entry:

```js
  { path: '/admin/rates', label: 'Rates & fees', icon: 'tag' },
```

and in `adminPage`, add above `if (active === '/admin/history') {`:

```js
    if (active === '/admin/rates') {
      const { ratesPage } = await import('/pages/admin-rates.js');
      return ratesPage(reload);
    }
```

- [ ] **Step 3: Style the checklist**

Append to `web/style.css`:

```css
/* The members an item is added to: a scrolling list of ticks. */
.checklist {
  display: grid;
  gap: 0.15rem;
  max-height: 16rem;
  overflow: auto;
  margin: 0.5rem 0;
  padding: 0.4rem;
  border: 1px solid var(--stroke);
  border-radius: 10px;
}

.checklist-row {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.3rem 0.4rem;
  border-radius: 8px;
  cursor: pointer;
}

.checklist-row:hover { background: var(--glass); }
.checklist-row[hidden] { display: none; }
.checklist-row input { width: auto; }
```

- [ ] **Step 4: Check the scripts parse**

Run (from the repo root, in Git Bash):

```bash
mkdir -p "${TMPDIR:-/tmp}/billing-check" && for f in web/pages/admin-rates.js web/pages/admin.js; do cp "$f" "${TMPDIR:-/tmp}/billing-check/$(basename "$f" .js).mjs" && node --check "${TMPDIR:-/tmp}/billing-check/$(basename "$f" .js).mjs" && echo "ok $f"; done
```

Expected: two `ok` lines.

- [ ] **Step 5: Check it in the browser**

Signed in as admin, on the demo with the Task 11 rate:

1. **Admin → Rates & fees**. Expected: *Rates & fees* lit on the admin bar; one row *1 Jan 2026* / *No end* / *£5.00* / *Demo*.
2. **Add rate** from *1 Feb 2026*, *£6*. Expected: refused, in the popup — *set an end date on the period from 1 Jan 2026 first*.
3. **Edit** the demo rate: To *31 Dec 2026*, save; then **Add rate** from *1 Jan 2027*, no end, *£6*. Expected: both rows, oldest first.
4. **Edit** the first rate to *£7*. Expected: on **Members**, Bo's Due goes from *£10.00* to *£14.00* — a rate change re-prices sessions already charged. Put it back to *£5*.
5. **Add an item to several members**: label *Competition fee*, *8*, Charge; type *e* in the search, **Select all shown** (Cleo, Dev, Eze …), then clear the search. Expected: the count reads the number ticked; **Add to selected members** toasts *Competition fee added to N members.* and clears the form; on **Members** each of them owes £8 more.
6. Stop the Functions host, fill the form again and press **Add to selected members**. Expected: an error ending *— press Add again to finish this same batch.* Start the host, press **Add** again. Expected: success, and each ticked member has exactly one new *Competition fee* line (open one member's Account tab to see it).
7. **Edit → Delete** the 2027 rate. Expected: the confirmation names its dates; afterwards only the first row remains.

- [ ] **Step 6: Commit**

```bash
git add web/pages/admin-rates.js web/pages/admin.js web/style.css
git commit -m "feat: Rates & fees — hourly rate periods, and an item for several members at once" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 14: Free session on the Slots screens

**Files:**
- Modify: `web/pages/admin-slots.js`

**Interfaces:**
- Consumes: `free` on `POST /api/manage/slots`, `PATCH /api/manage/slots/{id}` and the roster response (Task 9); `patch` from `/api.js`.
- Produces: a *Free session* checkbox on *Create slot*, and a *Free session* toggle on every roster page.

- [ ] **Step 1: The create form**

In `web/pages/admin-slots.js`, change the first line to

```js
import { get, post, patch, ApiError } from '/api.js';
```

add below `const maxPerCourt = el('input', { type: 'number', min: '1', placeholder: '5' });`:

```js
  const free = el('input', { type: 'checkbox' });
```

in the `post('/manage/slots', { … })` body, add after the `maxPerCourt` spread:

```js
          free: free.checked,
```

and replace

```js
      field('Courts', courts), field('Max per court', maxPerCourt)),
```

with

```js
      field('Courts', courts), field('Max per court', maxPerCourt),
      el('label', { class: 'form-field form-check' }, free, el('span', {}, 'Free session'))),
```

- [ ] **Step 2: The roster toggle**

In `rosterPage`, add above `return el('section', { class: 'card' },`:

```js
  // Re-prices this session for everyone who played it — even once it is over.
  // editSlot never reconciles, so no court moves and nobody is emailed.
  const freeToggle = el('input', { type: 'checkbox', ...(slot.free ? { checked: '' } : {}) });
  freeToggle.addEventListener('change', async () => {
    try {
      await patch(`/manage/slots/${slotId}`, { free: freeToggle.checked });
      toast(freeToggle.checked ? 'This session is now free.' : 'This session is charged again.', 'success');
      reload();
    } catch (e) {
      freeToggle.checked = !freeToggle.checked;
      toast(failed(e), 'error');
    }
  });
```

replace

```js
    el('p', { class: 'muted' },
      `${slot.confirmed}/${slot.capacity} confirmed, ${slot.courtCount} court(s), status ${slot.status}.`),
    el('div', { class: 'modal-actions' },
      el('button', { type: 'button', onclick: () => run({ kind: 'reallocate' }) }, 'Reallocate'),
      el('button', { type: 'button', onclick: () => run({ kind: 'clearPins' }) }, 'Clear pins')),
```

with

```js
    el('p', { class: 'muted' },
      `${slot.confirmed}/${slot.capacity} confirmed, ${slot.courtCount} court(s), status ${slot.status}`
      + `${slot.free ? ' · free session' : ''}.`),
    el('div', { class: 'modal-actions' },
      el('button', { type: 'button', onclick: () => run({ kind: 'reallocate' }) }, 'Reallocate'),
      el('button', { type: 'button', onclick: () => run({ kind: 'clearPins' }) }, 'Clear pins'),
      el('label', { class: 'form-check' }, freeToggle, el('span', {}, 'Free session'))),
```

- [ ] **Step 3: Check the script parses**

Run: `mkdir -p "${TMPDIR:-/tmp}/billing-check" && cp web/pages/admin-slots.js "${TMPDIR:-/tmp}/billing-check/admin-slots.mjs" && node --check "${TMPDIR:-/tmp}/billing-check/admin-slots.mjs" && echo ok`
Expected: `ok`.

- [ ] **Step 4: Check it in the browser**

Signed in as admin, with the £5 demo rate:

1. **Admin → Slots**, open the **Roster** of the seeded slot from six days ago. Tick **Free session**. Expected: toast *This session is now free.*; the header ends *· free session*; the roster is unchanged.
2. **Admin → Members**. Expected: Bo, Cleo and Dev now *£0.00*, still *2 h*. Bo's Account tab shows the session as *Free session*, *£0.00*.
3. Untick it. Expected: *This session is charged again.*; the three are back to *£10.00*.
4. **Create slot** with **Free session** ticked for any future time. Expected: its roster page shows the box already ticked.

- [ ] **Step 5: Commit**

```bash
git add web/pages/admin-slots.js
git commit -m "feat: mark a session free when creating it, or later from its roster" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 15: Seed, docs, and the whole walkthrough

**Files:**
- Modify: `api/scripts/seed.ts`, `README.md`, `docs/superpowers/decisions-log.md`

**Interfaces:**
- Consumes: `containers.settings`, `RatesDoc` (Tasks 2, 5); every screen from Tasks 11–14.
- Produces: a seeded demo rate, a README walkthrough step for billing, and decisions-log entries.

- [ ] **Step 1: Seed a rate**

In `api/scripts/seed.ts`, add `RatesDoc` to the type import:

```ts
import type { BookingEntry, CategoryDoc, EmailIndexDoc, PlayerDoc, RatesDoc, SlotDoc, VenueDoc } from '../src/domain/types.js';
```

and add directly below `await containers.venues.items.upsert(venue);`:

```ts
  // One open-ended rate from a fixed date, so the demo shows real dues from the
  // first sign-in and the billing start stays put when the seed is re-run on a
  // later day. It upserts the whole document, so a re-seed also resets any rate
  // changed on the Rates & fees screen — the same as it does for members.
  const rates: RatesDoc = {
    id: 'rates',
    periods: [{ id: 'rate_demo', from: '2026-01-01', to: null, pencePerHour: 500, note: 'Demo rate' }],
    updatedBy: 'p_admin',
    updatedAt: new Date().toISOString(),
  };
  await containers.settings.items.upsert(rates);
  console.log('rates ready: £5.00 an hour from 2026-01-01');
```

Run: `cd api && npx tsc --noEmit && npm run provision && npm run seed`
Expected: `tsc` prints nothing; provision lists `container ready: settings` and `container ready: accountLines`; seed prints `rates ready: £5.00 an hour from 2026-01-01`.

- [ ] **Step 2: The README**

In `README.md`:

1. In *Provision the Cosmos containers*, replace
   ```
   The API expects seven containers — `players`, `emailIndex`, `categories`,
   `venues`, `slots`, `authTokens` and `outbox`.
   ```
   with
   ```
   The API expects nine containers — `players`, `emailIndex`, `categories`,
   `venues`, `slots`, `authTokens`, `outbox`, `settings` (the hourly rates) and
   `accountLines` (items and payments, partitioned by player).
   ```
2. Directly above `### Run it`, add:
   ```
   The seed also sets one hourly rate — £5 an hour from 1 January 2026, with
   no end — so the demo shows real dues. Re-seeding rewrites it, which undoes
   any rate changed on **Rates & fees**, just as it undoes changes to members.
   After pulling this change into an existing demo, run `npm run provision`
   once more: it adds the two new containers and leaves the rest alone.
   ```
3. Directly above `### Troubleshooting`, add:
   ```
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
      the balance in words. A deactivated member still reaches it, from the
      link on their status page — they may still owe money.

   Hours show as **—** until a rate exists; Due never waits, since items and
   payments make it up whatever the rates.
   ```

- [ ] **Step 3: The decisions log**

In `docs/superpowers/decisions-log.md`, add at the end of *Design decisions that changed behaviour* (after the *An admin's demotion sticks.* entry):

```
**Session charges are derived on every read, never stored.** Balances cannot
drift from the history, and a rate change re-prices sessions with no
migration. The cost is a read of every finished slot since the billing start
(the earliest rate period's `from`) — the fan-out the club history's 366-day
cap exists to bound, bounded here by the billing start instead. *Revisit if
the Members list becomes noticeably slow: have the tick record an hours line
per player as each slot completes, and keep pricing on read.*

**All rate periods live in one document** (`settings/rates`), so the overlap
check and the write share one `If-Match`. *Cost if wrong: a club with hundreds
of periods would outgrow it — not a club's shape.*

**Money is whole pence everywhere below the screens.** The screens accept and
show pounds; nothing else ever sees a fraction.

**`/account` is routed ahead of the status gate**, and `/me/account` uses
`requirePlayer`: a deactivated member may still owe money and must be able to
see it, while every other page keeps showing them only their status.
```

- [ ] **Step 4: Run everything**

Run: `cd api && npm test && npx tsc --noEmit`
Expected: every test passes (the pre-billing count plus this plan's new tests), and `tsc` prints nothing.

- [ ] **Step 5: Walk the README step in the browser**

Reset the demo so the README's numbers hold (README → Troubleshooting → the full reset: `docker compose down -v`, `docker compose up -d cosmos`, then `cd api && npm run provision && npm run seed`), restart `func start --port 7071` on a fresh `npm run build`, and follow **#### 15. Billing** step by step as admin and then as Bo. Every figure it quotes must match. Then check once more, as a deactivated member, that the status page's link reaches their Account page.

- [ ] **Step 6: Commit**

```bash
git add api/scripts/seed.ts README.md docs/superpowers/decisions-log.md
git commit -m "docs: seed a demo rate, walk through billing, and record the decisions" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

