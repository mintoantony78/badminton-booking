# Badminton Booking Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the complete backend for the badminton court booking system — pure allocation domain, Cosmos persistence, every HTTP route, email delivery, the scheduled tick, and deployment to Azure Static Web Apps.

**Architecture:** All decision logic lives in pure functions under `api/src/domain/` with no I/O, no clock and no randomness, so the hard part (rank-based court allocation) is unit-testable in isolation and provably optimal. Around that sits a thin persistence layer that reads a slot aggregate, applies a pure transition, and writes it back under ETag optimistic concurrency with retries. Routes are Azure Functions v4 HTTP handlers; scheduled work arrives as an authenticated HTTP poke from a GitHub Actions cron because SWA managed functions cannot be timer-triggered.

**Tech Stack:** TypeScript 5.x, Node 20, Azure Functions v4 programming model (`@azure/functions` v4), `@azure/cosmos` v4, Vitest, fast-check (property tests), `jose` (JWT), Brevo transactional email over `fetch`, Azure Static Web Apps Free tier, Cosmos DB free tier.

**Spec:** `docs/superpowers/specs/2026-09-04-badminton-booking-design.md`

## Global Constraints

Copied verbatim from the spec. Every task's requirements implicitly include this section.

- Node 20; TypeScript strict mode on; ES2022 target; ESM modules.
- `minPerCourt` defaults to **4**, `maxPerCourt` defaults to **5**, both overridable per slot. `minPerCourt <= maxPerCourt` and `courtCount >= 1` are validated on slot create and edit.
- Slot capacity is **always computed** as `courtCount × maxPerCourt`, never stored independently.
- Cutoff = `startsAt − 24h`. It is simultaneously the withdrawal lock and the allocation deadline.
- Magic-link tokens: 32 random bytes, only the SHA-256 stored, 15-minute TTL, single use.
- Login rate limit: 5 `request-link` calls per email per hour.
- Session cookie: HS256 JWT, 30 days, `httpOnly`, `Secure`, `SameSite=Lax`.
- ETag write retries: 5, then HTTP 409.
- Outbox delivery attempts: 5.
- All timestamps stored UTC (ISO 8601, `Z`); Europe/London is a display concern only and never appears in the backend.
- Ranks are integers `>= 1`, 1 = strongest, duplicates permitted, ties broken by `bookedAt` then `playerId`.
- Every authenticated request re-reads the player document; cookie claims are never trusted for authorisation.
- Brevo free tier: 300 emails/day. Nothing in the backend may send an email per-poll or per-render.

---

## File Structure

```
api/
  package.json                 deps, scripts (test, build, start)
  tsconfig.json                strict, ES2022, ESM
  host.json                    Functions host config
  .funcignore
  src/
    domain/                    PURE — no imports from infra/, no I/O, no Date.now()
      types.ts                 all domain types and enums, single source of truth
      rules.ts                 capacityOf, cutoffAt, isAfterCutoff, validateSlotConfig
      allocation.ts            partition DP, pin seating, allocate()
      promotion.ts             choosePromotions()
      booking.ts               applyBooking, applyWithdrawal, applyAdminAction, applyAllocation
    infra/
      cosmos.ts                client, container handles, withEtagRetry
      jwt.ts                   signSession, verifySession
      email.ts                 queueEmail, dispatchOutbox, Brevo transport
      auth.ts                  requirePlayer, requireAdmin, requireCronSecret
      http.ts                  json(), problem() response helpers
    emails/
      templates.ts             template id -> { subject, text } renderers
    services/
      slotService.ts           read-modify-write orchestration + email queueing
      playerService.ts         registration, approval, lookup
    routes/
      register.ts  auth.ts  slots.ts  bookings.ts
      admin-players.ts  admin-taxonomy.ts  admin-slots.ts  admin-roster.ts
      cron.ts
    index.ts                   registers every route with the Functions app
  tests/
    domain/                    unit + property tests, no emulator needed
    integration/               requires Cosmos emulator, gated by COSMOS_EMULATOR=1
scripts/
  provision.ts                 idempotent container creation
.github/workflows/
  deploy.yml                   build + deploy to SWA
  cutoff.yml                   hourly POST /api/cron/tick
staticwebapp.config.json       SWA routing + fallback
```

**Boundary rule enforced throughout:** `src/domain/**` may not import from `src/infra/**`, `src/routes/**` or any Azure package. Task 1 adds a test that fails the build if it ever does.

---

## Task 1: Project scaffold, domain types, and slot rules

**Files:**
- Create: `api/package.json`, `api/tsconfig.json`, `api/host.json`, `api/.funcignore`, `api/vitest.config.ts`
- Create: `api/src/domain/types.ts`
- Create: `api/src/domain/rules.ts`
- Test: `api/tests/domain/rules.test.ts`, `api/tests/domain/purity.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: every domain type used by all later tasks —
  `PlayerStatus`, `BookingStatus`, `SlotStatus`, `PlayerDoc`, `BookingEntry`, `SlotDoc`, `AllocPlayer`, `AllocConfig`, `AllocCourt`, `AllocResult`;
  `capacityOf(slot: Pick<SlotDoc,'courtCount'|'maxPerCourt'>): number`,
  `cutoffAt(slot: Pick<SlotDoc,'startsAt'>): string`,
  `isAfterCutoff(slot: Pick<SlotDoc,'startsAt'>, now: Date): boolean`,
  `validateSlotConfig(cfg: {courtCount:number; maxPerCourt:number; minPerCourt:number}): string[]`.

- [ ] **Step 1: Create the package manifest and TypeScript config**

`api/package.json`:

```json
{
  "name": "badminton-api",
  "version": "1.0.0",
  "type": "module",
  "main": "dist/src/index.js",
  "scripts": {
    "build": "tsc",
    "test": "vitest run",
    "test:watch": "vitest",
    "start": "npm run build && func start"
  },
  "dependencies": {
    "@azure/functions": "^4.5.0",
    "@azure/cosmos": "^4.1.1",
    "jose": "^5.9.6"
  },
  "devDependencies": {
    "typescript": "^5.6.3",
    "vitest": "^2.1.4",
    "fast-check": "^3.23.1",
    "@types/node": "^20.16.11"
  }
}
```

`api/tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "outDir": "dist",
    "rootDir": ".",
    "esModuleInterop": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src/**/*.ts", "tests/**/*.ts"]
}
```

`api/host.json`:

```json
{
  "version": "2.0",
  "extensionBundle": {
    "id": "Microsoft.Azure.Functions.ExtensionBundle",
    "version": "[4.*, 5.0.0)"
  }
}
```

`api/.funcignore`:

```
tests
*.test.ts
vitest.config.ts
```

`api/vitest.config.ts`:

```ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});
```

Run: `cd api && npm install`

- [ ] **Step 2: Write the failing tests for slot rules and domain purity**

`api/tests/domain/rules.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { capacityOf, cutoffAt, isAfterCutoff, validateSlotConfig } from '../../src/domain/rules.js';

describe('capacityOf', () => {
  it('is courtCount times maxPerCourt', () => {
    expect(capacityOf({ courtCount: 3, maxPerCourt: 5 })).toBe(15);
    expect(capacityOf({ courtCount: 1, maxPerCourt: 5 })).toBe(5);
    expect(capacityOf({ courtCount: 4, maxPerCourt: 6 })).toBe(24);
  });
});

describe('cutoffAt', () => {
  it('is exactly 24 hours before the start', () => {
    expect(cutoffAt({ startsAt: '2026-09-08T18:00:00.000Z' }))
      .toBe('2026-09-07T18:00:00.000Z');
  });

  it('handles a start that crosses a month boundary', () => {
    expect(cutoffAt({ startsAt: '2026-10-01T09:30:00.000Z' }))
      .toBe('2026-09-30T09:30:00.000Z');
  });
});

describe('isAfterCutoff', () => {
  const slot = { startsAt: '2026-09-08T18:00:00.000Z' };

  it('is false a minute before the cutoff', () => {
    expect(isAfterCutoff(slot, new Date('2026-09-07T17:59:00.000Z'))).toBe(false);
  });

  it('is true exactly at the cutoff', () => {
    expect(isAfterCutoff(slot, new Date('2026-09-07T18:00:00.000Z'))).toBe(true);
  });

  it('is true after the cutoff', () => {
    expect(isAfterCutoff(slot, new Date('2026-09-08T12:00:00.000Z'))).toBe(true);
  });
});

describe('validateSlotConfig', () => {
  it('accepts the documented defaults', () => {
    expect(validateSlotConfig({ courtCount: 3, maxPerCourt: 5, minPerCourt: 4 })).toEqual([]);
  });

  it('rejects minPerCourt above maxPerCourt', () => {
    expect(validateSlotConfig({ courtCount: 3, maxPerCourt: 4, minPerCourt: 5 }))
      .toContain('minPerCourt must not exceed maxPerCourt');
  });

  it('rejects a slot with no courts', () => {
    expect(validateSlotConfig({ courtCount: 0, maxPerCourt: 5, minPerCourt: 4 }))
      .toContain('courtCount must be at least 1');
  });

  it('rejects a minPerCourt below 1', () => {
    expect(validateSlotConfig({ courtCount: 3, maxPerCourt: 5, minPerCourt: 0 }))
      .toContain('minPerCourt must be at least 1');
  });

  it('reports every problem at once rather than only the first', () => {
    expect(validateSlotConfig({ courtCount: 0, maxPerCourt: 2, minPerCourt: 3 })).toHaveLength(2);
  });
});
```

`api/tests/domain/purity.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DOMAIN_DIR = join(process.cwd(), 'src', 'domain');

describe('domain purity', () => {
  it('never imports infrastructure, routes or Azure packages', () => {
    const offenders: string[] = [];
    for (const file of readdirSync(DOMAIN_DIR).filter((f) => f.endsWith('.ts'))) {
      const source = readFileSync(join(DOMAIN_DIR, file), 'utf8');
      for (const banned of ['../infra', '../routes', '../services', '@azure/']) {
        if (source.includes(banned)) offenders.push(`${file} imports ${banned}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `cd api && npx vitest run tests/domain/rules.test.ts tests/domain/purity.test.ts`
Expected: FAIL — `Cannot find module '../../src/domain/rules.js'` and the purity test fails on a missing `src/domain` directory.

- [ ] **Step 4: Write the domain types**

`api/src/domain/types.ts`:

```ts
export type PlayerStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'DEACTIVATED';
export type BookingStatus = 'CONFIRMED' | 'WAITLISTED' | 'WITHDRAWN' | 'REMOVED';
export type SlotStatus = 'OPEN' | 'ALLOCATED' | 'UNDER_STRENGTH' | 'CANCELLED' | 'COMPLETED';

export interface PlayerDoc {
  id: string;
  email: string;
  name: string;
  phone?: string;
  rank: number | null;
  categoryId: string | null;
  status: PlayerStatus;
  isAdmin: boolean;
  createdAt: string;
  approvedAt?: string;
  approvedBy?: string;
}

export interface EmailIndexDoc {
  id: string;
  email: string;
  playerId: string;
}

export interface CategoryDoc {
  id: string;
  name: string;
  sortOrder: number;
}

export interface VenueDoc {
  id: string;
  name: string;
  address?: string;
  defaultCourtCount: number;
}

export interface BookingEntry {
  playerId: string;
  bookedAt: string;
  status: BookingStatus;
  court: number | null;
  pinned: boolean;
  withdrawnAt: string | null;
  removedBy: string | null;
}

export interface SlotDoc {
  id: string;
  venueId: string;
  venueName: string;
  startsAt: string;
  endsAt: string;
  courtCount: number;
  maxPerCourt: number;
  minPerCourt: number;
  status: SlotStatus;
  allocatedAt: string | null;
  courtsReleased: number;
  bookings: BookingEntry[];
  _etag?: string;
}

/** A player as the allocator sees them: rank plus the tie-breakers. */
export interface AllocPlayer {
  playerId: string;
  rank: number;
  bookedAt: string;
  pinnedCourt?: number;
}

export interface AllocConfig {
  courtCount: number;
  maxPerCourt: number;
  minPerCourt: number;
  /** Set only by the admin's "play anyway" decision on an UNDER_STRENGTH slot. */
  ignoreMinimum?: boolean;
}

export interface AllocCourt {
  court: number;
  playerIds: string[];
}

export interface AllocResult {
  courts: AllocCourt[];
  released: number;
  underStrength: boolean;
  totalSpread: number;
}
```

- [ ] **Step 5: Write the slot rules**

`api/src/domain/rules.ts`:

```ts
import type { SlotDoc } from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export function capacityOf(slot: Pick<SlotDoc, 'courtCount' | 'maxPerCourt'>): number {
  return slot.courtCount * slot.maxPerCourt;
}

export function cutoffAt(slot: Pick<SlotDoc, 'startsAt'>): string {
  return new Date(new Date(slot.startsAt).getTime() - DAY_MS).toISOString();
}

export function isAfterCutoff(slot: Pick<SlotDoc, 'startsAt'>, now: Date): boolean {
  return now.getTime() >= new Date(cutoffAt(slot)).getTime();
}

export function validateSlotConfig(cfg: {
  courtCount: number;
  maxPerCourt: number;
  minPerCourt: number;
}): string[] {
  const errors: string[] = [];
  if (!Number.isInteger(cfg.courtCount) || cfg.courtCount < 1) {
    errors.push('courtCount must be at least 1');
  }
  if (!Number.isInteger(cfg.minPerCourt) || cfg.minPerCourt < 1) {
    errors.push('minPerCourt must be at least 1');
  }
  if (cfg.minPerCourt > cfg.maxPerCourt) {
    errors.push('minPerCourt must not exceed maxPerCourt');
  }
  return errors;
}
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `cd api && npx vitest run tests/domain/rules.test.ts tests/domain/purity.test.ts`
Expected: PASS — 10 tests.

- [ ] **Step 7: Commit**

```bash
git add api/package.json api/tsconfig.json api/host.json api/.funcignore api/vitest.config.ts \
        api/src/domain/types.ts api/src/domain/rules.ts \
        api/tests/domain/rules.test.ts api/tests/domain/purity.test.ts
git commit -m "feat: scaffold api package with domain types and slot rules"
```

---

## Task 2: The partition DP — optimal court sizes without pins

This is the riskiest code in the system. It gets its own task, its own property
tests, and a brute-force oracle proving optimality.

**Files:**
- Create: `api/src/domain/allocation.ts`
- Test: `api/tests/domain/allocation.test.ts`

**Interfaces:**
- Consumes: `AllocPlayer`, `AllocConfig`, `AllocResult`, `AllocCourt` from `src/domain/types.ts` (Task 1).
- Produces:
  `comparePlayers(a: AllocPlayer, b: AllocPlayer): number` — rank asc, then `bookedAt` asc, then `playerId` asc;
  `partition(ranks: number[], k: number, minSize: number, maxSize: number): number[] | null` — group sizes minimising total spread, `null` when infeasible;
  `allocate(players: AllocPlayer[], config: AllocConfig): AllocResult`.
  Task 3 extends `allocate` with pin handling; Task 4 calls `allocate(...).totalSpread`.

- [ ] **Step 1: Write the failing tests**

`api/tests/domain/allocation.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { allocate, partition, comparePlayers } from '../../src/domain/allocation.js';
import type { AllocPlayer } from '../../src/domain/types.js';

/** Build n players with the given ranks, booked one minute apart. */
function players(ranks: number[]): AllocPlayer[] {
  return ranks.map((rank, i) => ({
    playerId: `p${i}`,
    rank,
    bookedAt: new Date(Date.UTC(2026, 8, 1, 10, i)).toISOString(),
  }));
}

const DEFAULTS = { courtCount: 3, maxPerCourt: 5, minPerCourt: 4 };

/** Every legal contiguous partition, enumerated exhaustively. The oracle. */
function bruteForceMinSpread(ranks: number[], k: number, minSize: number, maxSize: number): number | null {
  let best: number | null = null;
  const walk = (start: number, groupsLeft: number, spreadSoFar: number): void => {
    if (groupsLeft === 0) {
      if (start === ranks.length && (best === null || spreadSoFar < best)) best = spreadSoFar;
      return;
    }
    for (let size = minSize; size <= maxSize && start + size <= ranks.length; size++) {
      const end = start + size - 1;
      walk(start + size, groupsLeft - 1, spreadSoFar + (ranks[end]! - ranks[start]!));
    }
  };
  walk(0, k, 0);
  return best;
}

describe('comparePlayers', () => {
  it('orders by rank first', () => {
    const [a, b] = players([10, 2]);
    expect(comparePlayers(a!, b!)).toBeGreaterThan(0);
  });

  it('breaks equal ranks by booking time', () => {
    const a: AllocPlayer = { playerId: 'z', rank: 5, bookedAt: '2026-09-01T10:00:00.000Z' };
    const b: AllocPlayer = { playerId: 'a', rank: 5, bookedAt: '2026-09-01T11:00:00.000Z' };
    expect(comparePlayers(a, b)).toBeLessThan(0);
  });

  it('breaks equal rank and time by playerId so ordering is total', () => {
    const a: AllocPlayer = { playerId: 'a', rank: 5, bookedAt: '2026-09-01T10:00:00.000Z' };
    const b: AllocPlayer = { playerId: 'z', rank: 5, bookedAt: '2026-09-01T10:00:00.000Z' };
    expect(comparePlayers(a, b)).toBeLessThan(0);
  });
});

describe('partition', () => {
  it('returns null when the total cannot be split legally', () => {
    expect(partition([1, 2, 3], 1, 4, 5)).toBeNull();
  });

  it('splits at the natural rank gap rather than balancing sizes', () => {
    // Four tight ranks then a distant cluster of seven.
    const ranks = [1, 2, 3, 4, 50, 51, 52, 53, 54, 55, 56];
    expect(partition(ranks, 2, 4, 7)).toEqual([4, 7]);
  });

  it('prefers balanced sizes when total spread ties', () => {
    // Evenly spaced ranks: every split has identical total spread.
    const ranks = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(partition(ranks, 2, 4, 6)).toEqual([5, 5]);
  });
});

describe('allocate — worked examples from spec section 5.3', () => {
  const cases: Array<{ n: number; courts: number; sizes: number[]; released: number }> = [
    { n: 15, courts: 3, sizes: [5, 5, 5], released: 0 },
    { n: 13, courts: 3, sizes: [5, 4, 4], released: 0 },
    { n: 12, courts: 3, sizes: [4, 4, 4], released: 0 },
    { n: 11, courts: 2, sizes: [6, 5], released: 1 },
    { n: 8, courts: 2, sizes: [4, 4], released: 1 },
    { n: 7, courts: 1, sizes: [7], released: 2 },
    { n: 5, courts: 1, sizes: [5], released: 2 },
  ];

  for (const c of cases) {
    it(`seats ${c.n} players on ${c.courts} court(s) as ${c.sizes.join('/')}`, () => {
      // Evenly spaced ranks so the balanced tie-break decides the sizes.
      const result = allocate(players(Array.from({ length: c.n }, (_, i) => i + 1)), DEFAULTS);
      expect(result.underStrength).toBe(false);
      expect(result.courts.map((court) => court.playerIds.length)).toEqual(c.sizes);
      expect(result.released).toBe(c.released);
    });
  }

  it('reports UNDER_STRENGTH below the minimum with every court released', () => {
    const result = allocate(players([1, 2, 3]), DEFAULTS);
    expect(result.underStrength).toBe(true);
    expect(result.courts).toEqual([]);
    expect(result.released).toBe(3);
    expect(result.totalSpread).toBe(0);
  });

  it('opens a single court for any roster when ignoreMinimum is set', () => {
    const result = allocate(players([1, 2, 3]), { ...DEFAULTS, ignoreMinimum: true });
    expect(result.underStrength).toBe(false);
    expect(result.courts).toEqual([{ court: 1, playerIds: ['p0', 'p1', 'p2'] }]);
    expect(result.released).toBe(2);
  });
});

describe('allocate — rank grouping', () => {
  it('puts near ranks together and distant ranks apart', () => {
    const result = allocate(players([2, 3, 5, 8, 11, 60, 65, 70, 75, 80]), {
      courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
    });
    expect(result.courts[0]!.playerIds).toHaveLength(5);
    expect(result.courts[1]!.playerIds).toHaveLength(5);
    // Court 1 holds the strong cluster, court 2 the weak one.
    expect(result.totalSpread).toBe((11 - 2) + (80 - 60));
  });

  it('is deterministic across repeated calls with shuffled input', () => {
    const input = players([40, 3, 12, 7, 55, 2, 61, 19, 33, 8]);
    const a = allocate(input, { courtCount: 2, maxPerCourt: 5, minPerCourt: 4 });
    const b = allocate([...input].reverse(), { courtCount: 2, maxPerCourt: 5, minPerCourt: 4 });
    expect(a).toEqual(b);
  });
});

describe('allocate — properties', () => {
  const rosterArb = fc.record({
    ranks: fc.array(fc.integer({ min: 1, max: 200 }), { minLength: 1, maxLength: 20 }),
    courtCount: fc.integer({ min: 1, max: 4 }),
    maxPerCourt: fc.integer({ min: 4, max: 6 }),
    minPerCourt: fc.integer({ min: 2, max: 4 }),
  }).filter((r) => r.minPerCourt <= r.maxPerCourt);

  it('seats every player exactly once, or reports under strength', () => {
    fc.assert(fc.property(rosterArb, (r) => {
      const input = players(r.ranks);
      const result = allocate(input, r);
      if (result.underStrength) {
        expect(result.courts).toEqual([]);
        return;
      }
      const seated = result.courts.flatMap((c) => c.playerIds);
      expect(new Set(seated).size).toBe(input.length);
      expect(seated).toHaveLength(input.length);
    }));
  });

  it('never opens a court below minPerCourt and never exceeds maxAllowed', () => {
    fc.assert(fc.property(rosterArb, (r) => {
      const result = allocate(players(r.ranks), r);
      if (result.underStrength) return;
      const courtsOpen = result.courts.length;
      const maxAllowed = Math.max(r.maxPerCourt, Math.ceil(r.ranks.length / courtsOpen));
      for (const court of result.courts) {
        expect(court.playerIds.length).toBeGreaterThanOrEqual(r.minPerCourt);
        expect(court.playerIds.length).toBeLessThanOrEqual(maxAllowed);
      }
    }));
  });

  it('reports released as courtCount minus courts opened', () => {
    fc.assert(fc.property(rosterArb, (r) => {
      const result = allocate(players(r.ranks), r);
      const opened = result.underStrength ? 0 : result.courts.length;
      expect(result.released).toBe(r.courtCount - opened);
    }));
  });

  it('numbers courts 1..k with strongest players on court 1', () => {
    fc.assert(fc.property(rosterArb, (r) => {
      const result = allocate(players(r.ranks), r);
      if (result.underStrength) return;
      expect(result.courts.map((c) => c.court)).toEqual(
        result.courts.map((_, i) => i + 1),
      );
      const sortedRanks = [...r.ranks].sort((a, b) => a - b);
      const firstCourtSize = result.courts[0]!.playerIds.length;
      const highestOnCourt1 = sortedRanks[firstCourtSize - 1]!;
      const lowestOnCourt2 = sortedRanks[firstCourtSize];
      if (lowestOnCourt2 !== undefined) {
        expect(highestOnCourt1).toBeLessThanOrEqual(lowestOnCourt2);
      }
    }));
  });

  it('a fill-time allocation never releases a court', () => {
    fc.assert(fc.property(
      fc.record({
        courtCount: fc.integer({ min: 1, max: 4 }),
        maxPerCourt: fc.integer({ min: 4, max: 6 }),
        minPerCourt: fc.integer({ min: 2, max: 4 }),
      }).filter((c) => c.minPerCourt <= c.maxPerCourt),
      (cfg) => {
        const n = cfg.courtCount * cfg.maxPerCourt; // exactly capacity
        const result = allocate(players(Array.from({ length: n }, (_, i) => i + 1)), cfg);
        expect(result.released).toBe(0);
      },
    ));
  });
});

describe('partition — optimality against brute force', () => {
  it('matches the exhaustive minimum for every small roster', () => {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 1, max: 100 }), { minLength: 2, maxLength: 12 }),
      fc.integer({ min: 1, max: 3 }),
      (rawRanks, k) => {
        const ranks = [...rawRanks].sort((a, b) => a - b);
        const minSize = 2;
        const maxSize = Math.max(minSize, Math.ceil(ranks.length / k));
        const oracle = bruteForceMinSpread(ranks, k, minSize, maxSize);
        const sizes = partition(ranks, k, minSize, maxSize);
        if (oracle === null) {
          expect(sizes).toBeNull();
          return;
        }
        expect(sizes).not.toBeNull();
        let start = 0;
        let total = 0;
        for (const size of sizes!) {
          total += ranks[start + size - 1]! - ranks[start]!;
          start += size;
        }
        expect(total).toBe(oracle);
      },
    ), { numRuns: 300 });
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd api && npx vitest run tests/domain/allocation.test.ts`
Expected: FAIL — `Cannot find module '../../src/domain/allocation.js'`.

- [ ] **Step 3: Write the allocator**

`api/src/domain/allocation.ts`:

```ts
import type { AllocConfig, AllocCourt, AllocPlayer, AllocResult } from './types.js';

const INF = Number.POSITIVE_INFINITY;

/** Total order: rank, then booking time, then id. Makes allocation deterministic. */
export function comparePlayers(a: AllocPlayer, b: AllocPlayer): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.bookedAt !== b.bookedAt) return a.bookedAt < b.bookedAt ? -1 : 1;
  return a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0;
}

/**
 * Choose k contiguous group sizes over ascending `ranks` that minimise the sum of
 * each group's (max - min), breaking ties toward balanced sizes.
 *
 * Contiguity loses nothing: re-splitting two interleaved groups at their sorted
 * midpoint never increases the sum of ranges, and the swap preserves group sizes,
 * so the size constraints survive the exchange. The optimum is therefore always
 * reachable by choosing cut points alone.
 *
 * Returns null when no legal partition exists.
 */
export function partition(
  ranks: number[],
  k: number,
  minSize: number,
  maxSize: number,
): number[] | null {
  const n = ranks.length;
  const target = n / k;

  // spread[j][i] = best total spread for the first i players in j groups.
  const spread: number[][] = Array.from({ length: k + 1 }, () => new Array<number>(n + 1).fill(INF));
  const imbalance: number[][] = Array.from({ length: k + 1 }, () => new Array<number>(n + 1).fill(INF));
  const from: number[][] = Array.from({ length: k + 1 }, () => new Array<number>(n + 1).fill(-1));
  spread[0]![0] = 0;
  imbalance[0]![0] = 0;

  for (let j = 1; j <= k; j++) {
    for (let i = 1; i <= n; i++) {
      for (let size = minSize; size <= Math.min(maxSize, i); size++) {
        const p = i - size;
        const prevSpread = spread[j - 1]![p]!;
        if (prevSpread === INF) continue;
        const candidateSpread = prevSpread + (ranks[i - 1]! - ranks[p]!);
        const candidateImbalance = imbalance[j - 1]![p]! + (size - target) ** 2;
        const bestSpread = spread[j]![i]!;
        const better =
          candidateSpread < bestSpread ||
          (candidateSpread === bestSpread && candidateImbalance < imbalance[j]![i]!);
        if (better) {
          spread[j]![i] = candidateSpread;
          imbalance[j]![i] = candidateImbalance;
          from[j]![i] = p;
        }
      }
    }
  }

  if (spread[k]![n] === INF) return null;

  const sizes: number[] = [];
  let i = n;
  for (let j = k; j >= 1; j--) {
    const p = from[j]![i]!;
    sizes.unshift(i - p);
    i = p;
  }
  return sizes;
}

function buildCourts(sorted: AllocPlayer[], sizes: number[]): { courts: AllocCourt[]; totalSpread: number } {
  const courts: AllocCourt[] = [];
  let start = 0;
  let totalSpread = 0;
  for (const [index, size] of sizes.entries()) {
    const group = sorted.slice(start, start + size);
    courts.push({ court: index + 1, playerIds: group.map((p) => p.playerId) });
    totalSpread += group[group.length - 1]!.rank - group[0]!.rank;
    start += size;
  }
  return { courts, totalSpread };
}

export function allocate(players: AllocPlayer[], config: AllocConfig): AllocResult {
  const { courtCount, maxPerCourt, minPerCourt, ignoreMinimum } = config;
  const n = players.length;
  const underStrengthResult: AllocResult = {
    courts: [], released: courtCount, underStrength: true, totalSpread: 0,
  };

  if (n === 0) return underStrengthResult;

  const minSize = ignoreMinimum ? 1 : minPerCourt;
  const courtsOpen = ignoreMinimum ? 1 : Math.min(courtCount, Math.floor(n / minPerCourt));
  if (courtsOpen === 0) return underStrengthResult;

  const sorted = [...players].sort(comparePlayers);
  const maxAllowed = Math.max(maxPerCourt, Math.ceil(n / courtsOpen));
  const sizes = partition(sorted.map((p) => p.rank), courtsOpen, minSize, maxAllowed);
  if (sizes === null) return underStrengthResult;

  const { courts, totalSpread } = buildCourts(sorted, sizes);
  return { courts, released: courtCount - courtsOpen, underStrength: false, totalSpread };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd api && npx vitest run tests/domain/allocation.test.ts`
Expected: PASS — all cases including the 300-run brute-force optimality check.

- [ ] **Step 5: Commit**

```bash
git add api/src/domain/allocation.ts api/tests/domain/allocation.test.ts
git commit -m "feat: add optimal court allocation DP with brute-force verified optimality"
```

---

## Task 3: Pinned players and the court-dropping fallback

Spec section 5.4. The admin pins a player to a court; everyone else re-optimises
around them. Pins can make the target sizes infeasible, and the escape is to drop
a court and retry — which terminates because a single court always fits everyone.

**Files:**
- Modify: `api/src/domain/allocation.ts` (replace `allocate`, add `seatWithPins`)
- Test: `api/tests/domain/allocation-pins.test.ts`

**Interfaces:**
- Consumes: `partition`, `comparePlayers`, `buildCourts` from Task 2; `AllocPlayer.pinnedCourt`.
- Produces: `allocate` gains pin support with an unchanged signature. Also exports
  `MAX_PINS_ERROR: string` used by Task 13's `move`/`swap` guard.

- [ ] **Step 1: Write the failing tests**

`api/tests/domain/allocation-pins.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { allocate } from '../../src/domain/allocation.js';
import type { AllocPlayer } from '../../src/domain/types.js';

function player(id: string, rank: number, pinnedCourt?: number): AllocPlayer {
  return { playerId: id, rank, bookedAt: `2026-09-01T10:${String(rank % 60).padStart(2, '0')}:00.000Z`, pinnedCourt };
}

const DEFAULTS = { courtCount: 3, maxPerCourt: 5, minPerCourt: 4 };

describe('allocate with pins', () => {
  it('keeps a pinned player on their court while others re-optimise around them', () => {
    // 12 players; without pins they would be 4/4/4 in rank order.
    const roster = [
      player('a', 1), player('b', 2), player('c', 3), player('d', 4),
      player('e', 20), player('f', 21), player('g', 22), player('h', 23),
      player('i', 40), player('j', 41), player('k', 42), player('l', 43),
    ];
    // Pin the strongest player to court 3 against the allocator's wishes.
    roster[0] = player('a', 1, 3);

    const result = allocate(roster, DEFAULTS);
    expect(result.courts).toHaveLength(3);
    expect(result.courts[2]!.playerIds).toContain('a');
    // Every player still seated exactly once.
    expect(result.courts.flatMap((c) => c.playerIds).sort()).toEqual(
      ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'],
    );
  });

  it('honours two pins on different courts', () => {
    const roster = [
      player('a', 1, 2), player('b', 2), player('c', 3), player('d', 4),
      player('e', 20), player('f', 21), player('g', 22), player('h', 23, 1),
      player('i', 40), player('j', 41), player('k', 42), player('l', 43),
    ];
    const result = allocate(roster, DEFAULTS);
    expect(result.courts[1]!.playerIds).toContain('a');
    expect(result.courts[0]!.playerIds).toContain('h');
  });

  it('drops a court when pins make the target sizes infeasible', () => {
    // 12 players want 4/4/4, but six are pinned to court 1. No court can shrink
    // below the minimum of 4, so the only answer is two courts of six.
    const roster = [
      player('a', 1, 1), player('b', 2, 1), player('c', 3, 1),
      player('d', 4, 1), player('e', 5, 1), player('f', 6, 1),
      player('g', 20), player('h', 21), player('i', 22),
      player('j', 40), player('k', 41), player('l', 42),
    ];
    const result = allocate(roster, DEFAULTS);
    expect(result.courts).toHaveLength(2);
    expect(result.released).toBe(1);
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
      expect(result.courts[0]!.playerIds).toContain(id);
    }
    expect(result.courts.flatMap((c) => c.playerIds)).toHaveLength(12);
  });

  it('ignores a pin that names a court which no longer exists', () => {
    // Only 8 confirmed on a 3-court slot: two courts open, so a pin to court 3
    // cannot be honoured and is treated as unpinned rather than crashing.
    const roster = [
      player('a', 1), player('b', 2), player('c', 3), player('d', 4),
      player('e', 40), player('f', 41), player('g', 42), player('h', 43, 3),
    ];
    const result = allocate(roster, DEFAULTS);
    expect(result.courts).toHaveLength(2);
    expect(result.courts.flatMap((c) => c.playerIds)).toHaveLength(8);
  });

  it('always produces a feasible arrangement for arbitrary pins', () => {
    fc.assert(fc.property(
      fc.record({
        ranks: fc.array(fc.integer({ min: 1, max: 100 }), { minLength: 4, maxLength: 18 }),
        courtCount: fc.integer({ min: 1, max: 4 }),
        maxPerCourt: fc.integer({ min: 4, max: 6 }),
        minPerCourt: fc.integer({ min: 2, max: 4 }),
        pinSeed: fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 4, maxLength: 18 }),
      }).filter((r) => r.minPerCourt <= r.maxPerCourt),
      (r) => {
        const roster = r.ranks.map((rank, i) => {
          const pin = r.pinSeed[i] ?? 0;
          return player(`p${i}`, rank, pin === 0 ? undefined : pin);
        });
        const result = allocate(roster, r);
        if (result.underStrength) {
          expect(result.courts).toEqual([]);
          return;
        }
        // Feasible: everyone seated once, no court empty.
        const seated = result.courts.flatMap((c) => c.playerIds);
        expect(new Set(seated).size).toBe(roster.length);
        for (const court of result.courts) {
          expect(court.playerIds.length).toBeGreaterThan(0);
        }
        // Honoured pins land on the court they asked for, when it exists.
        for (const p of roster) {
          if (p.pinnedCourt !== undefined && p.pinnedCourt <= result.courts.length) {
            const seatedOn = result.courts.find((c) => c.playerIds.includes(p.playerId))!.court;
            expect(seatedOn).toBe(p.pinnedCourt);
          }
        }
      },
    ), { numRuns: 300 });
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd api && npx vitest run tests/domain/allocation-pins.test.ts`
Expected: FAIL — the first pin test fails because `allocate` currently ignores `pinnedCourt` and seats `a` on court 1.

- [ ] **Step 3: Replace `allocate` and add pin seating**

In `api/src/domain/allocation.ts`, replace the whole `allocate` function (and add
`MAX_PINS_ERROR` and `seatWithPins` above it):

```ts
export const MAX_PINS_ERROR = 'that court would hold more players than the maximum allows';

/**
 * Seat players when at least one is pinned. Returns null when the pins cannot be
 * honoured with this many courts — the caller then drops a court and retries.
 */
function seatWithPins(
  sorted: AllocPlayer[],
  sizes: number[],
  minSize: number,
  maxAllowed: number,
): { courts: AllocCourt[]; totalSpread: number } | null {
  const k = sizes.length;
  const working = [...sizes];
  const pinnedIds: string[][] = Array.from({ length: k }, () => []);

  for (const p of sorted) {
    // A pin naming a court that no longer exists is dropped, not honoured.
    if (p.pinnedCourt !== undefined && p.pinnedCourt >= 1 && p.pinnedCourt <= k) {
      pinnedIds[p.pinnedCourt - 1]!.push(p.playerId);
    }
  }

  for (const ids of pinnedIds) {
    if (ids.length > maxAllowed) return null;
  }

  // Grow courts that hold more pins than their target size, shrinking the largest
  // court that can spare a seat. Bounded by the total number of players.
  for (let guard = 0; guard <= sorted.length; guard++) {
    const short = working.findIndex((size, i) => size < pinnedIds[i]!.length);
    if (short === -1) break;
    let donor = -1;
    for (let i = 0; i < k; i++) {
      if (i === short) continue;
      if (working[i]! <= minSize || working[i]! <= pinnedIds[i]!.length) continue;
      if (donor === -1 || working[i]! > working[donor]!) donor = i;
    }
    if (donor === -1) return null;
    working[donor]!--;
    working[short]!++;
    if (working[short]! > maxAllowed) return null;
  }

  const pinnedSet = new Set(pinnedIds.flat());
  const unpinned = sorted.filter((p) => !pinnedSet.has(p.playerId));
  const byId = new Map(sorted.map((p) => [p.playerId, p]));

  const courts: AllocCourt[] = [];
  let cursor = 0;
  for (let i = 0; i < k; i++) {
    const seats = working[i]! - pinnedIds[i]!.length;
    const fillers = unpinned.slice(cursor, cursor + seats);
    cursor += seats;
    const members = [...pinnedIds[i]!, ...fillers.map((p) => p.playerId)]
      .map((id) => byId.get(id)!)
      .sort(comparePlayers);
    courts.push({ court: i + 1, playerIds: members.map((p) => p.playerId) });
  }
  if (cursor !== unpinned.length) return null;

  const totalSpread = courts.reduce((sum, court) => {
    const ranks = court.playerIds.map((id) => byId.get(id)!.rank);
    return sum + (Math.max(...ranks) - Math.min(...ranks));
  }, 0);

  return { courts, totalSpread };
}

export function allocate(players: AllocPlayer[], config: AllocConfig): AllocResult {
  const { courtCount, maxPerCourt, minPerCourt, ignoreMinimum } = config;
  const n = players.length;
  const underStrengthResult: AllocResult = {
    courts: [], released: courtCount, underStrength: true, totalSpread: 0,
  };

  if (n === 0) return underStrengthResult;

  const minSize = ignoreMinimum ? 1 : minPerCourt;
  const startingCourts = ignoreMinimum ? 1 : Math.min(courtCount, Math.floor(n / minPerCourt));
  if (startingCourts === 0) return underStrengthResult;

  const sorted = [...players].sort(comparePlayers);
  const hasPins = sorted.some((p) => p.pinnedCourt !== undefined);

  // Drop a court and retry when pins make an arrangement infeasible. Terminates:
  // one court always fits everyone, since maxAllowed grows to n.
  for (let courtsOpen = startingCourts; courtsOpen >= 1; courtsOpen--) {
    const maxAllowed = Math.max(maxPerCourt, Math.ceil(n / courtsOpen));
    const sizes = partition(sorted.map((p) => p.rank), courtsOpen, minSize, maxAllowed);
    if (sizes === null) continue;

    const seated = hasPins
      ? seatWithPins(sorted, sizes, minSize, maxAllowed)
      : buildCourts(sorted, sizes);
    if (seated === null) continue;

    return {
      courts: seated.courts,
      released: courtCount - courtsOpen,
      underStrength: false,
      totalSpread: seated.totalSpread,
    };
  }

  return underStrengthResult;
}
```

- [ ] **Step 4: Run both allocator test files to verify nothing regressed**

Run: `cd api && npx vitest run tests/domain/allocation.test.ts tests/domain/allocation-pins.test.ts`
Expected: PASS — Task 2's suite still green, plus 5 new pin tests.

- [ ] **Step 5: Commit**

```bash
git add api/src/domain/allocation.ts api/tests/domain/allocation-pins.test.ts
git commit -m "feat: honour admin court pins with a court-dropping feasibility fallback"
```

---

## Task 4: Waitlist promotion by best rank fit

Spec section 5.5. Promotion is not queue order — it is whichever waitlisted player
makes the courts tightest, scored by re-running the allocator per candidate.

**Files:**
- Create: `api/src/domain/promotion.ts`
- Test: `api/tests/domain/promotion.test.ts`

**Interfaces:**
- Consumes: `allocate` (Task 3), `comparePlayers` (Task 2), `AllocPlayer`, `AllocConfig`.
- Produces: `choosePromotions(confirmed: AllocPlayer[], waitlist: AllocPlayer[], capacity: number, config: AllocConfig): string[]` — the ids to promote, in the order they should be promoted.

- [ ] **Step 1: Write the failing tests**

`api/tests/domain/promotion.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { choosePromotions } from '../../src/domain/promotion.js';
import type { AllocPlayer } from '../../src/domain/types.js';

function p(id: string, rank: number, minute: number): AllocPlayer {
  return { playerId: id, rank, bookedAt: `2026-09-01T10:${String(minute).padStart(2, '0')}:00.000Z` };
}

const CONFIG = { courtCount: 2, maxPerCourt: 5, minPerCourt: 4 };

describe('choosePromotions', () => {
  it('promotes the best rank fit over the person who has waited longest', () => {
    // Spec section 12 scenario: Ivy(15) has withdrawn from court 1 (2/3/10/12).
    const confirmed = [
      p('asha', 2, 1), p('cy', 3, 2), p('eve', 10, 3), p('gus', 12, 4),
      p('jo', 60, 5), p('hal', 65, 6), p('fay', 70, 7), p('di', 75, 8), p('ben', 80, 9),
    ];
    const waitlist = [p('lu', 72, 10), p('kip', 5, 11), p('mo', 9, 12)];

    expect(choosePromotions(confirmed, waitlist, 10, CONFIG)).toEqual(['kip']);
  });

  it('promotes nobody when the slot is already at capacity', () => {
    const confirmed = Array.from({ length: 10 }, (_, i) => p(`c${i}`, i + 1, i));
    expect(choosePromotions(confirmed, [p('w', 5, 30)], 10, CONFIG)).toEqual([]);
  });

  it('promotes nobody when the waiting list is empty', () => {
    const confirmed = Array.from({ length: 8 }, (_, i) => p(`c${i}`, i + 1, i));
    expect(choosePromotions(confirmed, [], 10, CONFIG)).toEqual([]);
  });

  it('fills every free seat when several open at once', () => {
    // Three seats free; three on the waiting list, so all three go up.
    const confirmed = Array.from({ length: 7 }, (_, i) => p(`c${i}`, i + 1, i));
    const waitlist = [p('x', 50, 20), p('y', 8, 21), p('z', 9, 22)];
    const promoted = choosePromotions(confirmed, waitlist, 10, CONFIG);
    expect(promoted.sort()).toEqual(['x', 'y', 'z']);
  });

  it('re-scores between promotions rather than picking the top three at once', () => {
    // Two seats. Ranks 8 and 9 both sit near the confirmed cluster of 1..7;
    // 50 is far away. The two near ranks must win both seats.
    const confirmed = Array.from({ length: 8 }, (_, i) => p(`c${i}`, i + 1, i));
    const waitlist = [p('far', 90, 20), p('near1', 8, 21), p('near2', 9, 22)];
    const promoted = choosePromotions(confirmed, waitlist, 10, CONFIG);
    expect(promoted).toHaveLength(2);
    expect(promoted).not.toContain('far');
  });

  it('breaks a scoring tie by earliest booking', () => {
    // Two identical ranks: the earlier booking wins.
    const confirmed = Array.from({ length: 8 }, (_, i) => p(`c${i}`, i + 1, i));
    const waitlist = [p('later', 20, 40), p('earlier', 20, 30)];
    expect(choosePromotions(confirmed, waitlist, 9, CONFIG)).toEqual(['earlier']);
  });

  it('does not mutate the arrays it is given', () => {
    const confirmed = [p('a', 1, 1), p('b', 2, 2), p('c', 3, 3), p('d', 4, 4)];
    const waitlist = [p('e', 5, 5)];
    const confirmedCopy = [...confirmed];
    const waitlistCopy = [...waitlist];
    choosePromotions(confirmed, waitlist, 10, CONFIG);
    expect(confirmed).toEqual(confirmedCopy);
    expect(waitlist).toEqual(waitlistCopy);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd api && npx vitest run tests/domain/promotion.test.ts`
Expected: FAIL — `Cannot find module '../../src/domain/promotion.js'`.

- [ ] **Step 3: Write the promotion chooser**

`api/src/domain/promotion.ts`:

```ts
import { allocate } from './allocation.js';
import type { AllocConfig, AllocPlayer } from './types.js';

/**
 * Choose which waitlisted players fill the free seats, in order.
 *
 * Scores every candidate by the total rank spread the roster would have with them
 * added, and takes the lowest. Re-scores after each promotion, because promoting
 * one candidate changes which of the rest fits best. Ties go to the earliest
 * booking, then the lowest id, so the result is deterministic.
 */
export function choosePromotions(
  confirmed: AllocPlayer[],
  waitlist: AllocPlayer[],
  capacity: number,
  config: AllocConfig,
): string[] {
  const roster = [...confirmed];
  const candidates = [...waitlist];
  const promoted: string[] = [];

  while (roster.length < capacity && candidates.length > 0) {
    let bestIndex = -1;
    let bestSpread = Number.POSITIVE_INFINITY;

    for (const [index, candidate] of candidates.entries()) {
      const { totalSpread, underStrength } = allocate([...roster, candidate], config);
      // A roster still below the minimum has no courts and so no spread to compare.
      // Scoring it as the worst possible keeps every candidate comparable, and the
      // bestIndex === -1 check below still guarantees somebody is chosen.
      const score = underStrength ? Number.MAX_SAFE_INTEGER : totalSpread;
      const better =
        score < bestSpread ||
        (score === bestSpread &&
          bestIndex !== -1 &&
          compareByQueue(candidate, candidates[bestIndex]!) < 0);
      if (bestIndex === -1 || better) {
        bestIndex = index;
        bestSpread = score;
      }
    }

    const [winner] = candidates.splice(bestIndex, 1);
    roster.push(winner!);
    promoted.push(winner!.playerId);
  }

  return promoted;
}

/** Queue order for tie-breaking: earliest booking, then id. Rank is irrelevant here. */
function compareByQueue(a: AllocPlayer, b: AllocPlayer): number {
  if (a.bookedAt !== b.bookedAt) return a.bookedAt < b.bookedAt ? -1 : 1;
  return a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd api && npx vitest run tests/domain/promotion.test.ts`
Expected: PASS — 7 tests.

- [ ] **Step 5: Run the whole domain suite**

Run: `cd api && npx vitest run tests/domain`
Expected: PASS — Tasks 1 through 4 all green.

- [ ] **Step 6: Commit**

```bash
git add api/src/domain/promotion.ts api/tests/domain/promotion.test.ts
git commit -m "feat: promote waitlisted players by best rank fit rather than queue order"
```

---

## Task 5: Booking and withdrawal transitions

Spec section 6.1. Pure functions over a `SlotDoc`: no persistence, no clock of
their own — `now` is always passed in so tests can place themselves either side of
the cutoff.

**Files:**
- Create: `api/src/domain/booking.ts`
- Test: `api/tests/domain/booking.test.ts`

**Interfaces:**
- Consumes: `SlotDoc`, `BookingEntry`, `BookingStatus` (Task 1); `capacityOf`, `isAfterCutoff` (Task 1).
- Produces:
  `confirmedOf(slot: SlotDoc): BookingEntry[]`,
  `waitlistOf(slot: SlotDoc): BookingEntry[]` — ordered by `bookedAt`,
  `waitlistPosition(slot: SlotDoc, playerId: string): number | null` — 1-based,
  `applyBooking(slot: SlotDoc, playerId: string, now: Date): { slot: SlotDoc; status: 'CONFIRMED' | 'WAITLISTED' } | { error: string }`,
  `applyWithdrawal(slot: SlotDoc, playerId: string, now: Date): { slot: SlotDoc } | { error: string }`,
  `applyRemoval(slot: SlotDoc, playerId: string, removedBy: string, now: Date): { slot: SlotDoc } | { error: string }`.
  All return a **new** `SlotDoc`; the input is never mutated, which is what makes the ETag retry loop in Task 8 safe to re-run.

- [ ] **Step 1: Write the failing tests**

`api/tests/domain/booking.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import {
  applyBooking, applyWithdrawal, applyRemoval,
  confirmedOf, waitlistOf, waitlistPosition,
} from '../../src/domain/booking.js';
import type { BookingEntry, SlotDoc } from '../../src/domain/types.js';

const BEFORE_CUTOFF = new Date('2026-09-07T10:00:00.000Z');
const AFTER_CUTOFF = new Date('2026-09-08T10:00:00.000Z');

function booking(playerId: string, minute: number, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId,
    bookedAt: `2026-09-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
    status: 'CONFIRMED',
    court: null,
    pinned: false,
    withdrawnAt: null,
    removedBy: null,
    ...over,
  };
}

function slot(bookings: BookingEntry[] = [], over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 'slot_2026-09-08T1900_venue-a',
    venueId: 'venue-a',
    venueName: 'Venue A',
    startsAt: '2026-09-08T18:00:00.000Z',
    endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 2,
    maxPerCourt: 5,
    minPerCourt: 4,
    status: 'OPEN',
    allocatedAt: null,
    courtsReleased: 0,
    bookings,
    ...over,
  };
}

describe('confirmedOf / waitlistOf / waitlistPosition', () => {
  const s = slot([
    booking('a', 1),
    booking('b', 2, { status: 'WAITLISTED' }),
    booking('c', 3, { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T10:00:00.000Z' }),
    booking('d', 4, { status: 'WAITLISTED' }),
    booking('e', 5, { status: 'REMOVED', removedBy: 'admin' }),
  ]);

  it('counts only confirmed bookings', () => {
    expect(confirmedOf(s).map((b) => b.playerId)).toEqual(['a']);
  });

  it('orders the waiting list by booking time', () => {
    expect(waitlistOf(s).map((b) => b.playerId)).toEqual(['b', 'd']);
  });

  it('reports 1-based waitlist positions', () => {
    expect(waitlistPosition(s, 'b')).toBe(1);
    expect(waitlistPosition(s, 'd')).toBe(2);
  });

  it('returns null for someone not on the waiting list', () => {
    expect(waitlistPosition(s, 'a')).toBeNull();
    expect(waitlistPosition(s, 'nobody')).toBeNull();
  });
});

describe('applyBooking', () => {
  it('confirms while below capacity', () => {
    const result = applyBooking(slot(), 'a', BEFORE_CUTOFF);
    expect(result).toMatchObject({ status: 'CONFIRMED' });
    expect('slot' in result && result.slot.bookings).toHaveLength(1);
  });

  it('waitlists once capacity is reached', () => {
    const full = slot(Array.from({ length: 10 }, (_, i) => booking(`c${i}`, i)));
    const result = applyBooking(full, 'late', BEFORE_CUTOFF);
    expect(result).toMatchObject({ status: 'WAITLISTED' });
  });

  it('does not count withdrawn bookings toward capacity', () => {
    const bookings = Array.from({ length: 10 }, (_, i) => booking(`c${i}`, i));
    bookings[0] = booking('c0', 0, { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T10:00:00.000Z' });
    const result = applyBooking(slot(bookings), 'late', BEFORE_CUTOFF);
    expect(result).toMatchObject({ status: 'CONFIRMED' });
  });

  it('refuses a second live booking by the same player', () => {
    const result = applyBooking(slot([booking('a', 1)]), 'a', BEFORE_CUTOFF);
    expect(result).toEqual({ error: 'already booked on this slot' });
  });

  it('lets a withdrawn player re-book with a fresh timestamp at the back', () => {
    const withdrawn = slot([
      booking('a', 1, { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T10:00:00.000Z' }),
    ]);
    const result = applyBooking(withdrawn, 'a', BEFORE_CUTOFF);
    expect(result).toMatchObject({ status: 'CONFIRMED' });
    if ('slot' in result) {
      expect(result.slot.bookings).toHaveLength(2);
      expect(result.slot.bookings[1]!.bookedAt).toBe(BEFORE_CUTOFF.toISOString());
    }
  });

  it('refuses a booking after the cutoff', () => {
    expect(applyBooking(slot(), 'a', AFTER_CUTOFF))
      .toEqual({ error: 'bookings closed 24 hours before the start time' });
  });

  it('refuses a booking on a cancelled slot', () => {
    expect(applyBooking(slot([], { status: 'CANCELLED' }), 'a', BEFORE_CUTOFF))
      .toEqual({ error: 'this slot has been cancelled' });
  });

  it('does not mutate the slot it was given', () => {
    const original = slot();
    applyBooking(original, 'a', BEFORE_CUTOFF);
    expect(original.bookings).toHaveLength(0);
  });
});

describe('applyWithdrawal', () => {
  it('marks the booking withdrawn and stamps the time', () => {
    const result = applyWithdrawal(slot([booking('a', 1)]), 'a', BEFORE_CUTOFF);
    expect('slot' in result).toBe(true);
    if ('slot' in result) {
      expect(result.slot.bookings[0]!.status).toBe('WITHDRAWN');
      expect(result.slot.bookings[0]!.withdrawnAt).toBe(BEFORE_CUTOFF.toISOString());
      expect(result.slot.bookings[0]!.court).toBeNull();
    }
  });

  it('clears any pin so the freed seat does not hold a phantom placement', () => {
    const pinned = slot([booking('a', 1, { pinned: true, court: 2 })]);
    const result = applyWithdrawal(pinned, 'a', BEFORE_CUTOFF);
    if ('slot' in result) expect(result.slot.bookings[0]!.pinned).toBe(false);
  });

  it('refuses after the cutoff', () => {
    expect(applyWithdrawal(slot([booking('a', 1)]), 'a', AFTER_CUTOFF))
      .toEqual({ error: 'withdrawals close 24 hours before the start time' });
  });

  it('refuses when the player has no live booking', () => {
    expect(applyWithdrawal(slot(), 'a', BEFORE_CUTOFF))
      .toEqual({ error: 'no booking to withdraw' });
  });

  it('works for a waitlisted player too', () => {
    const result = applyWithdrawal(slot([booking('a', 1, { status: 'WAITLISTED' })]), 'a', BEFORE_CUTOFF);
    expect('slot' in result).toBe(true);
  });
});

describe('applyRemoval', () => {
  it('marks the booking removed and records who did it, even after the cutoff', () => {
    const result = applyRemoval(slot([booking('a', 1)]), 'a', 'admin-1', AFTER_CUTOFF);
    expect('slot' in result).toBe(true);
    if ('slot' in result) {
      expect(result.slot.bookings[0]!.status).toBe('REMOVED');
      expect(result.slot.bookings[0]!.removedBy).toBe('admin-1');
    }
  });

  it('refuses when the player has no live booking', () => {
    expect(applyRemoval(slot(), 'a', 'admin-1', AFTER_CUTOFF))
      .toEqual({ error: 'no booking to remove' });
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd api && npx vitest run tests/domain/booking.test.ts`
Expected: FAIL — `Cannot find module '../../src/domain/booking.js'`.

- [ ] **Step 3: Write the transitions**

`api/src/domain/booking.ts`:

```ts
import { capacityOf, isAfterCutoff } from './rules.js';
import type { BookingEntry, SlotDoc } from './types.js';

export type TransitionResult = { slot: SlotDoc } | { error: string };

function isLive(b: BookingEntry): boolean {
  return b.status === 'CONFIRMED' || b.status === 'WAITLISTED';
}

export function confirmedOf(slot: SlotDoc): BookingEntry[] {
  return slot.bookings.filter((b) => b.status === 'CONFIRMED');
}

export function waitlistOf(slot: SlotDoc): BookingEntry[] {
  return slot.bookings
    .filter((b) => b.status === 'WAITLISTED')
    .sort((a, b) => (a.bookedAt < b.bookedAt ? -1 : a.bookedAt > b.bookedAt ? 1 : 0));
}

/** 1-based queue position. Informational only — promotion is by rank fit (spec D4/D5). */
export function waitlistPosition(slot: SlotDoc, playerId: string): number | null {
  const index = waitlistOf(slot).findIndex((b) => b.playerId === playerId);
  return index === -1 ? null : index + 1;
}

function replaceBookings(slot: SlotDoc, bookings: BookingEntry[]): SlotDoc {
  return { ...slot, bookings };
}

export function applyBooking(
  slot: SlotDoc,
  playerId: string,
  now: Date,
): { slot: SlotDoc; status: 'CONFIRMED' | 'WAITLISTED' } | { error: string } {
  if (slot.status === 'CANCELLED') return { error: 'this slot has been cancelled' };
  if (slot.status === 'COMPLETED') return { error: 'this slot has already taken place' };
  if (isAfterCutoff(slot, now)) {
    return { error: 'bookings closed 24 hours before the start time' };
  }
  if (slot.bookings.some((b) => b.playerId === playerId && isLive(b))) {
    return { error: 'already booked on this slot' };
  }

  const status = confirmedOf(slot).length < capacityOf(slot) ? 'CONFIRMED' : 'WAITLISTED';
  const entry: BookingEntry = {
    playerId,
    bookedAt: now.toISOString(),
    status,
    court: null,
    pinned: false,
    withdrawnAt: null,
    removedBy: null,
  };
  return { slot: replaceBookings(slot, [...slot.bookings, entry]), status };
}

export function applyWithdrawal(slot: SlotDoc, playerId: string, now: Date): TransitionResult {
  if (slot.status === 'CANCELLED') return { error: 'this slot has been cancelled' };
  if (isAfterCutoff(slot, now)) {
    return { error: 'withdrawals close 24 hours before the start time' };
  }
  return release(slot, playerId, 'WITHDRAWN', { withdrawnAt: now.toISOString() }, 'no booking to withdraw');
}

export function applyRemoval(
  slot: SlotDoc,
  playerId: string,
  removedBy: string,
  _now: Date,
): TransitionResult {
  // Deliberately no cutoff check: the admin can always act (spec section 6.1).
  return release(slot, playerId, 'REMOVED', { removedBy }, 'no booking to remove');
}

function release(
  slot: SlotDoc,
  playerId: string,
  status: 'WITHDRAWN' | 'REMOVED',
  stamp: Partial<BookingEntry>,
  notFound: string,
): TransitionResult {
  const index = slot.bookings.findIndex((b) => b.playerId === playerId && isLive(b));
  if (index === -1) return { error: notFound };

  const bookings = [...slot.bookings];
  bookings[index] = {
    ...bookings[index]!,
    ...stamp,
    status,
    court: null,
    pinned: false,
  };
  return { slot: replaceBookings(slot, bookings) };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd api && npx vitest run tests/domain/booking.test.ts`
Expected: PASS — 18 tests.

- [ ] **Step 5: Commit**

```bash
git add api/src/domain/booking.ts api/tests/domain/booking.test.ts
git commit -m "feat: add pure booking, withdrawal and removal transitions"
```

---

## Task 6: Reconcile — promotion, allocation, and permanent court release

Spec sections 5.3 and 6.2. This is the single entry point every mutation calls
after changing a roster: promote into free seats, re-run allocation if the slot is
allocated or the cutoff has passed, and shrink `courtCount` permanently when a
court is released so a later admin addition cannot re-open a court the club has
already cancelled.

**Files:**
- Modify: `api/src/domain/booking.ts` (add `reconcile` and its result type)
- Test: `api/tests/domain/reconcile.test.ts`

**Interfaces:**
- Consumes: `allocate` (Task 3), `choosePromotions` (Task 4), `confirmedOf`, `waitlistOf` (Task 5), `capacityOf`, `isAfterCutoff` (Task 1).
- Produces:
  ```ts
  export type RankOf = (playerId: string) => number;
  export interface ReconcileOptions { forceAllocate?: boolean; ignoreMinimum?: boolean }
  export interface ReconcileResult {
    slot: SlotDoc;
    promoted: string[];                                    // player ids moved onto the roster
    courtChanges: { playerId: string; from: number | null; to: number | null }[];
    released: number;                                      // courts released by THIS reconcile
    underStrength: boolean;
  }
  export function reconcile(slot: SlotDoc, rankOf: RankOf, now: Date, options?: ReconcileOptions): ReconcileResult
  ```
  Task 8's `slotService` calls this and turns `promoted` / `courtChanges` / `released` into exactly the emails spec section 9 requires.

- [ ] **Step 1: Write the failing tests**

`api/tests/domain/reconcile.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { reconcile } from '../../src/domain/booking.js';
import type { BookingEntry, SlotDoc } from '../../src/domain/types.js';

const BEFORE_CUTOFF = new Date('2026-09-07T10:00:00.000Z');
const AFTER_CUTOFF = new Date('2026-09-08T10:00:00.000Z');

const RANKS: Record<string, number> = {
  asha: 2, cy: 3, eve: 10, gus: 12, ivy: 15,
  jo: 60, hal: 65, fay: 70, di: 75, ben: 80,
  lu: 72, kip: 5, mo: 9,
};
const rankOf = (id: string): number => RANKS[id] ?? 100;

function booking(playerId: string, minute: number, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId,
    bookedAt: `2026-09-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
    status: 'CONFIRMED', court: null, pinned: false, withdrawnAt: null, removedBy: null,
    ...over,
  };
}

function slot(bookings: BookingEntry[], over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 'slot_2026-09-08T1900_venue-a',
    venueId: 'venue-a', venueName: 'Venue A',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
    status: 'OPEN', allocatedAt: null, courtsReleased: 0,
    bookings,
    ...over,
  };
}

const TEN = ['asha', 'cy', 'eve', 'gus', 'ivy', 'jo', 'hal', 'fay', 'di', 'ben'];

describe('reconcile — allocation on fill', () => {
  it('allocates and sets ALLOCATED when the slot reaches capacity', () => {
    const s = slot(TEN.map((id, i) => booking(id, i)));
    const result = reconcile(s, rankOf, BEFORE_CUTOFF);

    expect(result.slot.status).toBe('ALLOCATED');
    expect(result.slot.allocatedAt).toBe(BEFORE_CUTOFF.toISOString());
    expect(result.released).toBe(0);
    // Court 1 holds the strong cluster.
    const court1 = result.slot.bookings.filter((b) => b.court === 1).map((b) => b.playerId);
    expect(court1.sort()).toEqual(['asha', 'cy', 'eve', 'gus', 'ivy']);
  });

  it('leaves an unfilled slot OPEN and unallocated before the cutoff', () => {
    const s = slot(TEN.slice(0, 8).map((id, i) => booking(id, i)));
    const result = reconcile(s, rankOf, BEFORE_CUTOFF);
    expect(result.slot.status).toBe('OPEN');
    expect(result.slot.bookings.every((b) => b.court === null)).toBe(true);
    expect(result.courtChanges).toEqual([]);
  });

  it('reports court changes only for players who actually moved', () => {
    const allocated = slot(
      TEN.map((id, i) => booking(id, i, { court: i < 5 ? 1 : 2 })),
      { status: 'ALLOCATED', allocatedAt: BEFORE_CUTOFF.toISOString() },
    );
    const result = reconcile(allocated, rankOf, BEFORE_CUTOFF);
    expect(result.courtChanges).toEqual([]);
  });
});

describe('reconcile — promotion into freed seats', () => {
  it('promotes the best rank fit, not the longest wait', () => {
    // Ivy has withdrawn from court 1; Lu waited longest but Kip fits best.
    const bookings = [
      ...TEN.filter((id) => id !== 'ivy').map((id, i) => booking(id, i)),
      booking('ivy', 4, { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T10:00:00.000Z' }),
      booking('lu', 20, { status: 'WAITLISTED' }),
      booking('kip', 21, { status: 'WAITLISTED' }),
      booking('mo', 22, { status: 'WAITLISTED' }),
    ];
    const result = reconcile(slot(bookings, { status: 'ALLOCATED' }), rankOf, BEFORE_CUTOFF);

    expect(result.promoted).toEqual(['kip']);
    const kip = result.slot.bookings.find((b) => b.playerId === 'kip')!;
    expect(kip.status).toBe('CONFIRMED');
    expect(result.slot.bookings.find((b) => b.playerId === 'lu')!.status).toBe('WAITLISTED');
  });

  it('promotes nobody when the roster is already full', () => {
    const bookings = [
      ...TEN.map((id, i) => booking(id, i)),
      booking('kip', 21, { status: 'WAITLISTED' }),
    ];
    expect(reconcile(slot(bookings), rankOf, BEFORE_CUTOFF).promoted).toEqual([]);
  });
});

describe('reconcile — the cutoff', () => {
  it('allocates an unfilled slot once the cutoff has passed', () => {
    const s = slot(TEN.slice(0, 8).map((id, i) => booking(id, i)));
    const result = reconcile(s, rankOf, AFTER_CUTOFF);
    expect(result.slot.status).toBe('ALLOCATED');
    expect(result.slot.bookings.filter((b) => b.court !== null)).toHaveLength(8);
  });

  it('marks a slot UNDER_STRENGTH when too few confirmed at the cutoff', () => {
    const s = slot(TEN.slice(0, 3).map((id, i) => booking(id, i)));
    const result = reconcile(s, rankOf, AFTER_CUTOFF);
    expect(result.slot.status).toBe('UNDER_STRENGTH');
    expect(result.underStrength).toBe(true);
    expect(result.slot.bookings.every((b) => b.court === null)).toBe(true);
  });

  it('opens one court for an UNDER_STRENGTH slot when the admin plays anyway', () => {
    const s = slot(TEN.slice(0, 3).map((id, i) => booking(id, i)), { status: 'UNDER_STRENGTH' });
    const result = reconcile(s, rankOf, AFTER_CUTOFF, { ignoreMinimum: true });
    expect(result.slot.status).toBe('ALLOCATED');
    expect(result.slot.bookings.filter((b) => b.court === 1)).toHaveLength(3);
  });
});

describe('reconcile — permanent court release', () => {
  it('reduces courtCount and accumulates courtsReleased', () => {
    // 3-court slot, only 5 confirmed at the cutoff: one court opens, two released.
    const s = slot(TEN.slice(0, 5).map((id, i) => booking(id, i)), { courtCount: 3 });
    const result = reconcile(s, rankOf, AFTER_CUTOFF);

    expect(result.released).toBe(2);
    expect(result.slot.courtCount).toBe(1);
    expect(result.slot.courtsReleased).toBe(2);
  });

  it('does not re-open a released court when the admin adds a player later', () => {
    // After the release above, courtCount is 1. Adding players must not grow it back.
    const afterRelease = slot(
      TEN.slice(0, 9).map((id, i) => booking(id, i)),
      { courtCount: 1, courtsReleased: 2, status: 'ALLOCATED' },
    );
    const result = reconcile(afterRelease, rankOf, AFTER_CUTOFF);

    expect(result.slot.courtCount).toBe(1);
    expect(result.released).toBe(0);
    expect(result.slot.bookings.filter((b) => b.court === 1)).toHaveLength(9);
  });

  it('leaves confirmed players in place when a release drops capacity below the roster', () => {
    // 11 confirmed on a 3x5 slot at the cutoff: 2 courts open (6/5), 1 released,
    // courtCount drops to 2 so capacity becomes 10 — below the 11 already confirmed.
    const ids = [...TEN, 'kip'];
    const s = slot(ids.map((id, i) => booking(id, i)), { courtCount: 3 });
    const result = reconcile(s, rankOf, AFTER_CUTOFF);

    expect(result.slot.courtCount).toBe(2);
    expect(result.slot.bookings.filter((b) => b.status === 'CONFIRMED')).toHaveLength(11);
    expect(result.slot.bookings.filter((b) => b.court !== null)).toHaveLength(11);
  });
});

describe('reconcile — pins', () => {
  it('keeps a pinned player on their court', () => {
    const bookings = TEN.map((id, i) => booking(id, i, { court: i < 5 ? 1 : 2 }));
    bookings[0] = booking('asha', 0, { court: 2, pinned: true });
    const result = reconcile(slot(bookings, { status: 'ALLOCATED' }), rankOf, BEFORE_CUTOFF);
    expect(result.slot.bookings.find((b) => b.playerId === 'asha')!.court).toBe(2);
  });
});

describe('reconcile — purity', () => {
  it('does not mutate the slot it was given', () => {
    const s = slot(TEN.map((id, i) => booking(id, i)));
    const snapshot = JSON.stringify(s);
    reconcile(s, rankOf, BEFORE_CUTOFF);
    expect(JSON.stringify(s)).toBe(snapshot);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd api && npx vitest run tests/domain/reconcile.test.ts`
Expected: FAIL — `reconcile` is not exported from `booking.js`.

- [ ] **Step 3: Add `reconcile` to `api/src/domain/booking.ts`**

Add these imports at the top of the file:

```ts
import { allocate } from './allocation.js';
import { choosePromotions } from './promotion.js';
import type { AllocPlayer } from './types.js';
```

Then append:

```ts
export type RankOf = (playerId: string) => number;

export interface ReconcileOptions {
  /** Allocate even if the slot is neither full nor past its cutoff. */
  forceAllocate?: boolean;
  /** The admin's "play anyway" decision on an UNDER_STRENGTH slot. */
  ignoreMinimum?: boolean;
}

export interface ReconcileResult {
  slot: SlotDoc;
  promoted: string[];
  courtChanges: { playerId: string; from: number | null; to: number | null }[];
  released: number;
  underStrength: boolean;
}

function toAllocPlayers(entries: BookingEntry[], rankOf: RankOf): AllocPlayer[] {
  return entries.map((b) => ({
    playerId: b.playerId,
    rank: rankOf(b.playerId),
    bookedAt: b.bookedAt,
    ...(b.pinned && b.court !== null ? { pinnedCourt: b.court } : {}),
  }));
}

/**
 * Bring a slot back to a consistent state after any roster change: fill free seats
 * from the waiting list by best rank fit, then re-run court allocation if the slot
 * is full, already allocated, or past its cutoff.
 *
 * A court released here is released permanently — courtCount shrinks — so that a
 * later admin addition cannot re-open a court the club has already cancelled with
 * the venue. That can leave confirmed > capacity, which is legal: capacity governs
 * new bookings only and confirmed players are never evicted.
 */
export function reconcile(
  slot: SlotDoc,
  rankOf: RankOf,
  now: Date,
  options: ReconcileOptions = {},
): ReconcileResult {
  const terminal = slot.status === 'CANCELLED' || slot.status === 'COMPLETED';
  if (terminal) {
    return { slot, promoted: [], courtChanges: [], released: 0, underStrength: false };
  }

  const config = {
    courtCount: slot.courtCount,
    maxPerCourt: slot.maxPerCourt,
    minPerCourt: slot.minPerCourt,
    ignoreMinimum: options.ignoreMinimum,
  };

  // 1. Promote into any free seats.
  const promoted = choosePromotions(
    toAllocPlayers(confirmedOf(slot), rankOf),
    toAllocPlayers(waitlistOf(slot), rankOf),
    capacityOf(slot),
    config,
  );
  const promotedSet = new Set(promoted);
  let bookings = slot.bookings.map((b) =>
    promotedSet.has(b.playerId) && b.status === 'WAITLISTED'
      ? { ...b, status: 'CONFIRMED' as const }
      : b,
  );

  let working: SlotDoc = { ...slot, bookings };

  // 2. Decide whether to allocate at all.
  const full = confirmedOf(working).length >= capacityOf(working);
  const shouldAllocate =
    options.forceAllocate === true ||
    options.ignoreMinimum === true ||
    working.status === 'ALLOCATED' ||
    working.status === 'UNDER_STRENGTH' ||
    full ||
    isAfterCutoff(working, now);

  if (!shouldAllocate) {
    return { slot: working, promoted, courtChanges: [], released: 0, underStrength: false };
  }

  const result = allocate(toAllocPlayers(confirmedOf(working), rankOf), config);

  const before = new Map(slot.bookings.map((b) => [b.playerId, b.court]));
  const courtOf = new Map<string, number>();
  for (const court of result.courts) {
    for (const id of court.playerIds) courtOf.set(id, court.court);
  }

  bookings = working.bookings.map((b) =>
    b.status === 'CONFIRMED'
      ? { ...b, court: courtOf.get(b.playerId) ?? null }
      : { ...b, court: null },
  );

  const courtChanges = bookings
    .filter((b) => (before.get(b.playerId) ?? null) !== b.court)
    .map((b) => ({ playerId: b.playerId, from: before.get(b.playerId) ?? null, to: b.court }));

  working = {
    ...working,
    bookings,
    status: result.underStrength ? 'UNDER_STRENGTH' : 'ALLOCATED',
    allocatedAt: result.underStrength ? working.allocatedAt : now.toISOString(),
    // A release is permanent: shrink the slot so it is never silently undone.
    courtCount: result.underStrength ? working.courtCount : working.courtCount - result.released,
    courtsReleased: result.underStrength
      ? working.courtsReleased
      : working.courtsReleased + result.released,
  };

  return {
    slot: working,
    promoted,
    courtChanges: result.underStrength ? [] : courtChanges,
    released: result.underStrength ? 0 : result.released,
    underStrength: result.underStrength,
  };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd api && npx vitest run tests/domain/reconcile.test.ts`
Expected: PASS — 12 tests.

- [ ] **Step 5: Run the whole domain suite to confirm nothing regressed**

Run: `cd api && npx vitest run tests/domain`
Expected: PASS — every test from Tasks 1 through 6.

- [ ] **Step 6: Commit**

```bash
git add api/src/domain/booking.ts api/tests/domain/reconcile.test.ts
git commit -m "feat: reconcile promotion, allocation and permanent court release"
```

---

## Task 7: Cosmos persistence and the ETag retry loop

Spec sections 4 and 6.3. The retry loop is the reason Tasks 5 and 6 return new
objects instead of mutating: on a 412 we re-read and re-apply the same pure
function, which is only correct if it has no memory of the previous attempt.

**Files:**
- Create: `api/src/infra/cosmos.ts`
- Create: `scripts/provision.ts`
- Test: `api/tests/infra/cosmos.test.ts` (unit, no emulator), `api/tests/integration/etag.test.ts` (emulator)

**Interfaces:**
- Consumes: `SlotDoc`, `PlayerDoc`, `EmailIndexDoc`, `CategoryDoc`, `VenueDoc` (Task 1).
- Produces:
  `containers: { players, emailIndex, categories, venues, slots, authTokens, outbox }` — each an `@azure/cosmos` `Container`;
  `class ConflictExhausted extends Error`;
  `withEtagRetry<T extends { _etag?: string }>(read: () => Promise<{ doc: T } | null>, mutate: (doc: T) => T | { error: string }, write: (doc: T, etag: string) => Promise<void>, attempts?: number): Promise<{ doc: T } | { error: string }>`;
  `readSlot(id: string): Promise<SlotDoc | null>`, `writeSlot(slot: SlotDoc, etag: string): Promise<void>`.

- [ ] **Step 1: Write the failing unit test for the retry loop**

`api/tests/infra/cosmos.test.ts`:

```ts
import { describe, it, expect, vi } from 'vitest';
import { withEtagRetry, ConflictExhausted } from '../../src/infra/cosmos.js';

interface Doc { id: string; n: number; _etag?: string }

describe('withEtagRetry', () => {
  it('writes once when there is no contention', async () => {
    const read = vi.fn().mockResolvedValue({ doc: { id: 'a', n: 1, _etag: 'e1' } });
    const write = vi.fn().mockResolvedValue(undefined);

    const result = await withEtagRetry<Doc>(read, (d) => ({ ...d, n: d.n + 1 }), write);

    expect(result).toEqual({ doc: { id: 'a', n: 2, _etag: 'e1' } });
    expect(read).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ n: 2 }), 'e1');
  });

  it('re-reads and re-applies the mutation after a 412', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce({ doc: { id: 'a', n: 1, _etag: 'e1' } })
      .mockResolvedValueOnce({ doc: { id: 'a', n: 5, _etag: 'e2' } });
    const write = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('precondition'), { code: 412 }))
      .mockResolvedValueOnce(undefined);

    const result = await withEtagRetry<Doc>(read, (d) => ({ ...d, n: d.n + 1 }), write);

    // The second attempt built on the RE-READ value (5), not the stale one.
    expect(result).toEqual({ doc: { id: 'a', n: 6, _etag: 'e2' } });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('gives up after five attempts', async () => {
    const read = vi.fn().mockResolvedValue({ doc: { id: 'a', n: 1, _etag: 'e1' } });
    const write = vi.fn().mockRejectedValue(Object.assign(new Error('precondition'), { code: 412 }));

    await expect(withEtagRetry<Doc>(read, (d) => d, write)).rejects.toBeInstanceOf(ConflictExhausted);
    expect(write).toHaveBeenCalledTimes(5);
  });

  it('returns the mutation error without writing', async () => {
    const read = vi.fn().mockResolvedValue({ doc: { id: 'a', n: 1, _etag: 'e1' } });
    const write = vi.fn();

    const result = await withEtagRetry<Doc>(read, () => ({ error: 'not allowed' }), write);

    expect(result).toEqual({ error: 'not allowed' });
    expect(write).not.toHaveBeenCalled();
  });

  it('returns null-document as an error rather than throwing', async () => {
    const read = vi.fn().mockResolvedValue(null);
    const result = await withEtagRetry<Doc>(read, (d) => d, vi.fn());
    expect(result).toEqual({ error: 'not found' });
  });

  it('rethrows errors that are not 412', async () => {
    const read = vi.fn().mockResolvedValue({ doc: { id: 'a', n: 1, _etag: 'e1' } });
    const write = vi.fn().mockRejectedValue(Object.assign(new Error('boom'), { code: 500 }));
    await expect(withEtagRetry<Doc>(read, (d) => d, write)).rejects.toThrow('boom');
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd api && npx vitest run tests/infra/cosmos.test.ts`
Expected: FAIL — `Cannot find module '../../src/infra/cosmos.js'`.

- [ ] **Step 3: Write the Cosmos layer**

`api/src/infra/cosmos.ts`:

```ts
import { CosmosClient, type Container } from '@azure/cosmos';
import type { SlotDoc } from '../domain/types.js';

const DATABASE_ID = 'badminton';

export const CONTAINER_SPECS = [
  { id: 'players', partitionKey: '/id' },
  { id: 'emailIndex', partitionKey: '/email' },
  { id: 'categories', partitionKey: '/id' },
  { id: 'venues', partitionKey: '/id' },
  { id: 'slots', partitionKey: '/id' },
  { id: 'authTokens', partitionKey: '/id', defaultTtl: -1 },
  { id: 'outbox', partitionKey: '/id' },
] as const;

let client: CosmosClient | undefined;

function db() {
  if (!client) {
    const endpoint = process.env.COSMOS_ENDPOINT;
    const key = process.env.COSMOS_KEY;
    if (!endpoint || !key) throw new Error('COSMOS_ENDPOINT and COSMOS_KEY must be set');
    client = new CosmosClient({ endpoint, key });
  }
  return client.database(DATABASE_ID);
}

function container(id: string): Container {
  return db().container(id);
}

export const containers = {
  get players() { return container('players'); },
  get emailIndex() { return container('emailIndex'); },
  get categories() { return container('categories'); },
  get venues() { return container('venues'); },
  get slots() { return container('slots'); },
  get authTokens() { return container('authTokens'); },
  get outbox() { return container('outbox'); },
};

export class ConflictExhausted extends Error {
  constructor() {
    super('someone else just changed this booking — please try again');
    this.name = 'ConflictExhausted';
  }
}

function isPreconditionFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: number }).code === 412;
}

/**
 * Read, apply a pure mutation, write with If-Match. On a 412 the document is
 * re-read and the mutation re-applied from scratch — which is only sound because
 * the domain transitions never mutate their input.
 */
export async function withEtagRetry<T extends { _etag?: string }>(
  read: () => Promise<{ doc: T } | null>,
  mutate: (doc: T) => T | { error: string },
  write: (doc: T, etag: string) => Promise<void>,
  attempts = 5,
): Promise<{ doc: T } | { error: string }> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const current = await read();
    if (current === null) return { error: 'not found' };

    const etag = current.doc._etag;
    if (etag === undefined) throw new Error('document has no _etag; cannot write safely');

    const mutated = mutate(current.doc);
    if ('error' in mutated && typeof (mutated as { error: unknown }).error === 'string') {
      return mutated as { error: string };
    }

    try {
      await write(mutated as T, etag);
      return { doc: mutated as T };
    } catch (error) {
      if (!isPreconditionFailure(error)) throw error;
    }
  }
  throw new ConflictExhausted();
}

export async function readSlot(id: string): Promise<SlotDoc | null> {
  try {
    const { resource } = await containers.slots.item(id, id).read<SlotDoc>();
    return resource ?? null;
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: number }).code === 404) {
      return null;
    }
    throw error;
  }
}

export async function writeSlot(slot: SlotDoc, etag: string): Promise<void> {
  await containers.slots.item(slot.id, slot.id).replace(slot, {
    accessCondition: { type: 'IfMatch', condition: etag },
  });
}
```

- [ ] **Step 4: Run the unit test to verify it passes**

Run: `cd api && npx vitest run tests/infra/cosmos.test.ts`
Expected: PASS — 6 tests.

- [ ] **Step 5: Write the provisioning script**

`scripts/provision.ts`:

```ts
import { CosmosClient } from '@azure/cosmos';
import { CONTAINER_SPECS } from '../api/src/infra/cosmos.js';

const endpoint = process.env.COSMOS_ENDPOINT;
const key = process.env.COSMOS_KEY;
if (!endpoint || !key) {
  console.error('Set COSMOS_ENDPOINT and COSMOS_KEY before running provision.');
  process.exit(1);
}

const client = new CosmosClient({ endpoint, key });

const { database } = await client.databases.createIfNotExists({ id: 'badminton' });
console.log(`database ready: ${database.id}`);

for (const spec of CONTAINER_SPECS) {
  const { container } = await database.containers.createIfNotExists({
    id: spec.id,
    partitionKey: { paths: [spec.partitionKey] },
    ...('defaultTtl' in spec ? { defaultTtl: spec.defaultTtl } : {}),
  });
  console.log(`container ready: ${container.id}`);
}
```

- [ ] **Step 6: Write the emulator integration test for the real race**

`api/tests/integration/etag.test.ts`:

```ts
import { describe, it, expect, beforeAll } from 'vitest';
import { containers, readSlot, writeSlot, withEtagRetry } from '../../src/infra/cosmos.js';
import { applyBooking } from '../../src/domain/booking.js';
import type { SlotDoc } from '../../src/domain/types.js';

// Emulator-only. Run with: COSMOS_EMULATOR=1 npx vitest run tests/integration
const enabled = process.env.COSMOS_EMULATOR === '1';
const maybe = enabled ? describe : describe.skip;

const NOW = new Date('2026-09-07T10:00:00.000Z');

maybe('last-seat race against Cosmos', () => {
  const slotId = `slot_race_${Date.now()}`;

  beforeAll(async () => {
    const slot: SlotDoc = {
      id: slotId, venueId: 'venue-a', venueName: 'Venue A',
      startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
      courtCount: 1, maxPerCourt: 5, minPerCourt: 4,
      status: 'OPEN', allocatedAt: null, courtsReleased: 0,
      bookings: Array.from({ length: 4 }, (_, i) => ({
        playerId: `seat${i}`, bookedAt: NOW.toISOString(), status: 'CONFIRMED' as const,
        court: null, pinned: false, withdrawnAt: null, removedBy: null,
      })),
    };
    await containers.slots.items.upsert(slot);
  });

  it('gives the last seat to exactly one of two simultaneous bookers', async () => {
    const book = (playerId: string) =>
      withEtagRetry<SlotDoc>(
        async () => {
          const doc = await readSlot(slotId);
          return doc ? { doc } : null;
        },
        (doc) => {
          const result = applyBooking(doc, playerId, NOW);
          return 'error' in result ? result : result.slot;
        },
        (doc, etag) => writeSlot(doc, etag),
      );

    await Promise.all([book('racer-a'), book('racer-b')]);

    const final = await readSlot(slotId);
    const confirmed = final!.bookings.filter((b) => b.status === 'CONFIRMED');
    const waitlisted = final!.bookings.filter((b) => b.status === 'WAITLISTED');

    expect(confirmed).toHaveLength(5);
    expect(waitlisted).toHaveLength(1);
    expect(['racer-a', 'racer-b']).toContain(waitlisted[0]!.playerId);
  });
});
```

- [ ] **Step 7: Provision the emulator and run the integration test**

Run (PowerShell, with the Cosmos emulator running):

```powershell
$env:COSMOS_ENDPOINT = "https://localhost:8081"
$env:COSMOS_KEY = "C2y6yDjf5/R+ob0N8A7Cgv30VRDJIWEHLM+4QDU5DE2nQ9nDuVTqobD4b8mGGyPMbIZnqyMsEcaGQy67XIw/Jw=="
$env:NODE_TLS_REJECT_UNAUTHORIZED = "0"
node --experimental-strip-types scripts/provision.ts
cd api; $env:COSMOS_EMULATOR = "1"; npx vitest run tests/integration/etag.test.ts
```

Expected: provisioning prints eight "ready" lines; the race test passes with exactly one waitlisted racer.

- [ ] **Step 8: Commit**

```bash
git add api/src/infra/cosmos.ts scripts/provision.ts \
        api/tests/infra/cosmos.test.ts api/tests/integration/etag.test.ts
git commit -m "feat: add Cosmos persistence with ETag retry and provisioning script"
```

---

## Task 8: Email templates, outbox, and Brevo delivery

Spec sections 9 and 11. State commits before any email is queued, and delivery
failure never rolls a booking back. Magic links are the one inline send.

**Files:**
- Create: `api/src/emails/templates.ts`
- Create: `api/src/infra/email.ts`
- Test: `api/tests/emails/templates.test.ts`, `api/tests/infra/email.test.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks except types.
- Produces:
  `type TemplateId = 'MAGIC_LINK' | 'REGISTRATION_RECEIVED' | 'REGISTRATION_PENDING' | 'REGISTRATION_APPROVED' | 'REGISTRATION_REJECTED' | 'BOOKING_ACK' | 'SLOT_ALLOCATED' | 'WAITLIST_PROMOTED' | 'COURT_CHANGED' | 'WITHDRAWAL_CONFIRMED' | 'REMOVED_BY_ADMIN' | 'COURTS_RELEASED' | 'SLOT_UNDER_STRENGTH' | 'SLOT_CANCELLED'`;
  `render(template: TemplateId, payload: Record<string, unknown>): { subject: string; text: string }`;
  `queueEmail(to: string, template: TemplateId, payload: Record<string, unknown>): Promise<void>`;
  `dispatchOutbox(limit?: number): Promise<{ sent: number; failed: number }>`;
  `sendNow(to: string, template: TemplateId, payload: Record<string, unknown>): Promise<void>` — magic links only.

- [ ] **Step 1: Write the failing template tests**

`api/tests/emails/templates.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { render } from '../../src/emails/templates.js';

describe('render', () => {
  it('renders a magic link with the sign-in URL', () => {
    const { subject, text } = render('MAGIC_LINK', {
      url: 'https://club.example/api/auth/callback?token=abc',
    });
    expect(subject).toBe('Your sign-in link');
    expect(text).toContain('https://club.example/api/auth/callback?token=abc');
    expect(text).toContain('15 minutes');
  });

  it('names the court and the players on it when a slot is allocated', () => {
    const { subject, text } = render('SLOT_ALLOCATED', {
      venueName: 'Venue A',
      startsAt: '2026-09-08T18:00:00.000Z',
      court: 2,
      courtMates: ['Ben Rao (rank 12)', 'Cy Lin (rank 15)'],
    });
    expect(subject).toContain('Venue A');
    expect(text).toContain('Court 2');
    expect(text).toContain('Ben Rao (rank 12)');
  });

  it('words a waitlist position as informational, never as a promise', () => {
    const { text } = render('BOOKING_ACK', {
      venueName: 'Venue A',
      startsAt: '2026-09-08T18:00:00.000Z',
      status: 'WAITLISTED',
      position: 3,
    });
    expect(text).toContain('currently 3rd in line');
    expect(text).toContain('closest match in rank');
    // Spec D5: must never imply the queue decides.
    expect(text).not.toMatch(/you are next/i);
    expect(text).not.toMatch(/next in line/i);
  });

  it('tells the admin to release the venue booking when courts are dropped', () => {
    const { subject, text } = render('COURTS_RELEASED', {
      venueName: 'Venue A',
      startsAt: '2026-09-08T18:00:00.000Z',
      released: 2,
      remaining: 1,
    });
    expect(subject).toContain('court');
    expect(text).toContain('2 court');
    expect(text).toContain('release');
  });

  it('renders every template id without throwing', () => {
    const ids = [
      'MAGIC_LINK', 'REGISTRATION_RECEIVED', 'REGISTRATION_PENDING',
      'REGISTRATION_APPROVED', 'REGISTRATION_REJECTED', 'BOOKING_ACK',
      'SLOT_ALLOCATED', 'WAITLIST_PROMOTED', 'COURT_CHANGED',
      'WITHDRAWAL_CONFIRMED', 'REMOVED_BY_ADMIN', 'COURTS_RELEASED',
      'SLOT_UNDER_STRENGTH', 'SLOT_CANCELLED',
    ] as const;
    for (const id of ids) {
      const out = render(id, {
        url: 'https://x', venueName: 'V', startsAt: '2026-09-08T18:00:00.000Z',
        court: 1, courtMates: [], status: 'CONFIRMED', position: 1,
        released: 1, remaining: 1, name: 'A', confirmed: 3, minPerCourt: 4, reason: 'test',
      });
      expect(out.subject.length).toBeGreaterThan(0);
      expect(out.text.length).toBeGreaterThan(0);
    }
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd api && npx vitest run tests/emails/templates.test.ts`
Expected: FAIL — `Cannot find module '../../src/emails/templates.js'`.

- [ ] **Step 3: Write the templates**

`api/src/emails/templates.ts`:

```ts
export type TemplateId =
  | 'MAGIC_LINK' | 'REGISTRATION_RECEIVED' | 'REGISTRATION_PENDING'
  | 'REGISTRATION_APPROVED' | 'REGISTRATION_REJECTED' | 'BOOKING_ACK'
  | 'SLOT_ALLOCATED' | 'WAITLIST_PROMOTED' | 'COURT_CHANGED'
  | 'WITHDRAWAL_CONFIRMED' | 'REMOVED_BY_ADMIN' | 'COURTS_RELEASED'
  | 'SLOT_UNDER_STRENGTH' | 'SLOT_CANCELLED';

type Payload = Record<string, unknown>;

const str = (p: Payload, k: string): string => String(p[k] ?? '');
const num = (p: Payload, k: string): number => Number(p[k] ?? 0);
const list = (p: Payload, k: string): string[] => (Array.isArray(p[k]) ? (p[k] as string[]) : []);

/** "Tuesday 8 September, 7:00 pm" in the club's timezone. */
function when(iso: string): string {
  if (!iso) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    weekday: 'long', day: 'numeric', month: 'long',
    hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(new Date(iso));
}

function ordinal(n: number): string {
  const rest = n % 100;
  if (rest >= 11 && rest <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}

function session(p: Payload): string {
  return `${str(p, 'venueName')}, ${when(str(p, 'startsAt'))}`;
}

export function render(template: TemplateId, payload: Payload): { subject: string; text: string } {
  switch (template) {
    case 'MAGIC_LINK':
      return {
        subject: 'Your sign-in link',
        text: `Sign in to court booking:\n\n${str(payload, 'url')}\n\n`
          + 'This link works once and expires in 15 minutes. '
          + 'If you did not ask to sign in, ignore this email.',
      };

    case 'REGISTRATION_RECEIVED':
      return {
        subject: 'Registration received',
        text: `Thanks ${str(payload, 'name')} — your registration is with the club admin. `
          + 'You will get an email once it is approved, and you can book from then on.',
      };

    case 'REGISTRATION_PENDING':
      return {
        subject: `New registration: ${str(payload, 'name')}`,
        text: `${str(payload, 'name')} has registered. `
          + 'Approve them in the admin console and set their rank and category.',
      };

    case 'REGISTRATION_APPROVED':
      return {
        subject: 'You can now book courts',
        text: `You are approved. Your rank is ${num(payload, 'rank')} `
          + `(${str(payload, 'category')}). Sign in and book a slot.`,
      };

    case 'REGISTRATION_REJECTED':
      return {
        subject: 'Registration not approved',
        text: 'The club admin did not approve your registration. '
          + 'Contact them directly if you think this is a mistake.',
      };

    case 'BOOKING_ACK': {
      const confirmed = str(payload, 'status') === 'CONFIRMED';
      return {
        subject: `Booking ${confirmed ? 'confirmed' : 'received'}: ${session(payload)}`,
        text: confirmed
          ? `You are booked for ${session(payload)}. `
            + 'Your court will be emailed once the session is allocated.'
          : `${session(payload)} is full, so you are on the waiting list — `
            + `currently ${ordinal(num(payload, 'position'))} in line. `
            + 'If a place opens, it goes to whoever is the closest match in rank '
            + 'for the court with the free seat, so your position can change.',
      };
    }

    case 'SLOT_ALLOCATED': {
      const mates = list(payload, 'courtMates');
      return {
        subject: `Your court for ${session(payload)}`,
        text: `${session(payload)}\n\nCourt ${num(payload, 'court')}\n\n`
          + (mates.length > 0
            ? `Playing with:\n${mates.map((m) => `  - ${m}`).join('\n')}`
            : 'You are the only player on this court so far.'),
      };
    }

    case 'WAITLIST_PROMOTED':
      return {
        subject: `A place opened up: ${session(payload)}`,
        text: `You are off the waiting list and confirmed for ${session(payload)} `
          + `on court ${num(payload, 'court')}.`,
      };

    case 'COURT_CHANGED':
      return {
        subject: `Court change for ${session(payload)}`,
        text: `Your court for ${session(payload)} has changed to court ${num(payload, 'court')}.`,
      };

    case 'WITHDRAWAL_CONFIRMED':
      return {
        subject: `Withdrawn from ${session(payload)}`,
        text: `You are no longer booked for ${session(payload)}.`,
      };

    case 'REMOVED_BY_ADMIN':
      return {
        subject: `Removed from ${session(payload)}`,
        text: `The club admin has removed you from ${session(payload)}. `
          + 'Contact them if you were not expecting this.',
      };

    case 'COURTS_RELEASED':
      return {
        subject: `Release ${num(payload, 'released')} court(s): ${session(payload)}`,
        text: `${session(payload)} did not fill. `
          + `${num(payload, 'released')} court(s) are not needed and `
          + `${num(payload, 'remaining')} will be used. `
          + 'Release the unused courts with the venue.',
      };

    case 'SLOT_UNDER_STRENGTH':
      return {
        subject: `Too few players: ${session(payload)}`,
        text: `${session(payload)} has only ${num(payload, 'confirmed')} confirmed, `
          + `below the minimum of ${num(payload, 'minPerCourt')} for a court. `
          + 'Cancel it or choose to play anyway in the admin console.',
      };

    case 'SLOT_CANCELLED':
      return {
        subject: `Cancelled: ${session(payload)}`,
        text: `${session(payload)} is cancelled. ${str(payload, 'reason')}`.trim(),
      };
  }
}
```

- [ ] **Step 4: Run the template tests to verify they pass**

Run: `cd api && npx vitest run tests/emails/templates.test.ts`
Expected: PASS — 5 tests.

- [ ] **Step 5: Write the failing outbox tests**

`api/tests/infra/email.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const items = { create: vi.fn(), query: vi.fn() };
const item = vi.fn();
vi.mock('../../src/infra/cosmos.js', () => ({
  containers: { outbox: { items, item } },
}));

import { queueEmail, dispatchOutbox, sendNow, MAX_ATTEMPTS } from '../../src/infra/email.js';

describe('email outbox', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    process.env.BREVO_API_KEY = 'test-key';
    process.env.BREVO_SENDER = 'club@example.com';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 201, text: async () => '' }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('queueEmail writes a PENDING document and sends nothing', async () => {
    items.create.mockResolvedValue({});
    await queueEmail('a@example.com', 'WITHDRAWAL_CONFIRMED', { venueName: 'V', startsAt: '2026-09-08T18:00:00.000Z' });

    expect(items.create).toHaveBeenCalledWith(expect.objectContaining({
      to: 'a@example.com', template: 'WITHDRAWAL_CONFIRMED', status: 'PENDING', attempts: 0,
    }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('dispatchOutbox sends pending mail and marks it SENT', async () => {
    const replace = vi.fn().mockResolvedValue({});
    item.mockReturnValue({ replace });
    items.query.mockReturnValue({ fetchAll: async () => ({ resources: [
      { id: 'e1', to: 'a@example.com', template: 'WITHDRAWAL_CONFIRMED',
        payload: { venueName: 'V', startsAt: '2026-09-08T18:00:00.000Z' },
        status: 'PENDING', attempts: 0, lastError: null, createdAt: '2026-09-01T00:00:00.000Z' },
    ] }) });

    const result = await dispatchOutbox();

    expect(result).toEqual({ sent: 1, failed: 0 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(replace).toHaveBeenCalledWith(expect.objectContaining({ status: 'SENT', attempts: 1 }));
  });

  it('records a failure without losing the message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'brevo down' }));
    const replace = vi.fn().mockResolvedValue({});
    item.mockReturnValue({ replace });
    items.query.mockReturnValue({ fetchAll: async () => ({ resources: [
      { id: 'e1', to: 'a@example.com', template: 'WITHDRAWAL_CONFIRMED',
        payload: { venueName: 'V', startsAt: '2026-09-08T18:00:00.000Z' },
        status: 'PENDING', attempts: 2, lastError: null, createdAt: '2026-09-01T00:00:00.000Z' },
    ] }) });

    const result = await dispatchOutbox();

    expect(result).toEqual({ sent: 0, failed: 1 });
    expect(replace).toHaveBeenCalledWith(expect.objectContaining({
      status: 'FAILED', attempts: 3, lastError: expect.stringContaining('500'),
    }));
  });

  it('stops retrying after the attempt limit', async () => {
    items.query.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
    await dispatchOutbox();
    const [query] = items.query.mock.calls[0]!;
    expect(JSON.stringify(query)).toContain(String(MAX_ATTEMPTS));
  });

  it('sendNow throws so a magic-link failure surfaces to the caller', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 429, text: async () => 'rate limited' }));
    await expect(sendNow('a@example.com', 'MAGIC_LINK', { url: 'https://x' })).rejects.toThrow(/429/);
  });
});
```

- [ ] **Step 6: Run it to verify it fails**

Run: `cd api && npx vitest run tests/infra/email.test.ts`
Expected: FAIL — `Cannot find module '../../src/infra/email.js'`.

- [ ] **Step 7: Write the email infrastructure**

`api/src/infra/email.ts`:

```ts
import { containers } from './cosmos.js';
import { render, type TemplateId } from '../emails/templates.js';

export const MAX_ATTEMPTS = 5;

interface OutboxDoc {
  id: string;
  to: string;
  template: TemplateId;
  payload: Record<string, unknown>;
  status: 'PENDING' | 'SENT' | 'FAILED';
  attempts: number;
  lastError: string | null;
  createdAt: string;
}

async function transmit(to: string, template: TemplateId, payload: Record<string, unknown>): Promise<void> {
  const apiKey = process.env.BREVO_API_KEY;
  const sender = process.env.BREVO_SENDER;
  if (!apiKey || !sender) throw new Error('BREVO_API_KEY and BREVO_SENDER must be set');

  const { subject, text } = render(template, payload);
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': apiKey, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { email: sender, name: 'Court Booking' },
      to: [{ email: to }],
      subject,
      textContent: text,
    }),
  });

  if (!response.ok) {
    throw new Error(`brevo responded ${response.status}: ${await response.text()}`);
  }
}

/** Queue a notification. Never sends inline, so a Brevo outage cannot fail a booking. */
export async function queueEmail(
  to: string,
  template: TemplateId,
  payload: Record<string, unknown>,
): Promise<void> {
  const doc: OutboxDoc = {
    id: `eml_${crypto.randomUUID()}`,
    to, template, payload,
    status: 'PENDING', attempts: 0, lastError: null,
    createdAt: new Date().toISOString(),
  };
  await containers.outbox.items.create(doc);
}

/** Magic links only: the player is waiting, so a failure must reach them. */
export async function sendNow(
  to: string,
  template: TemplateId,
  payload: Record<string, unknown>,
): Promise<void> {
  await transmit(to, template, payload);
}

export async function dispatchOutbox(limit = 50): Promise<{ sent: number; failed: number }> {
  const { resources } = await containers.outbox.items.query<OutboxDoc>({
    query: 'SELECT TOP @limit * FROM c WHERE c.status IN ("PENDING", "FAILED") AND c.attempts < @max ORDER BY c.createdAt ASC',
    parameters: [{ name: '@limit', value: limit }, { name: '@max', value: MAX_ATTEMPTS }],
  }).fetchAll();

  let sent = 0;
  let failed = 0;

  for (const doc of resources) {
    const attempts = doc.attempts + 1;
    try {
      await transmit(doc.to, doc.template, doc.payload);
      await containers.outbox.item(doc.id, doc.id).replace({ ...doc, status: 'SENT', attempts, lastError: null });
      sent++;
    } catch (error) {
      await containers.outbox.item(doc.id, doc.id).replace({
        ...doc, status: 'FAILED', attempts, lastError: String(error),
      });
      failed++;
    }
  }

  return { sent, failed };
}
```

- [ ] **Step 8: Run both email test files to verify they pass**

Run: `cd api && npx vitest run tests/emails tests/infra/email.test.ts`
Expected: PASS — 10 tests.

- [ ] **Step 9: Commit**

```bash
git add api/src/emails/templates.ts api/src/infra/email.ts \
        api/tests/emails/templates.test.ts api/tests/infra/email.test.ts
git commit -m "feat: add email templates with outbox delivery and inline magic-link send"
```

---

## Task 9: Session cookies, request guards, and HTTP helpers

Spec section 7. Authorisation re-reads the player document on every request, so a
revoked admin loses access immediately rather than in 30 days.

**Files:**
- Create: `api/src/infra/jwt.ts`, `api/src/infra/http.ts`, `api/src/infra/auth.ts`
- Test: `api/tests/infra/jwt.test.ts`, `api/tests/infra/auth.test.ts`

**Interfaces:**
- Consumes: `containers` (Task 7), `PlayerDoc` (Task 1).
- Produces:
  `signSession(playerId: string): Promise<string>`, `verifySession(token: string): Promise<string | null>`,
  `sessionCookie(token: string): string`, `clearCookie(): string`,
  `json(status: number, body: unknown, headers?: Record<string,string>): HttpResponseInit`,
  `problem(status: number, message: string): HttpResponseInit`,
  `type Guarded = { player: PlayerDoc } | { response: HttpResponseInit }`,
  `requirePlayer(req: HttpRequest): Promise<Guarded>`,
  `requireApproved(req: HttpRequest): Promise<Guarded>`,
  `requireAdmin(req: HttpRequest): Promise<Guarded>`,
  `requireCronSecret(req: HttpRequest): HttpResponseInit | null`.

  **Why `Guarded` is a wrapper rather than `PlayerDoc | HttpResponseInit`:** both
  of those have a `status` property — `PlayerDoc.status` is a `PlayerStatus`,
  `HttpResponseInit.status` is a number — so `if ('status' in who)` is true for a
  *successful* guard too, and every route would return the player document as its
  HTTP response. The wrapper gives the union a discriminant that cannot collide.
  Every route does:
  ```ts
  const auth = await requireX(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;
  ```

- [ ] **Step 1: Write the failing tests**

`api/tests/infra/jwt.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import { signSession, verifySession, sessionCookie, clearCookie } from '../../src/infra/jwt.js';

describe('session tokens', () => {
  beforeEach(() => {
    process.env.JWT_SECRET = 'a-test-secret-that-is-at-least-32-bytes-long';
  });

  it('round-trips a player id', async () => {
    const token = await signSession('p_123');
    expect(await verifySession(token)).toBe('p_123');
  });

  it('rejects a tampered token', async () => {
    const token = await signSession('p_123');
    expect(await verifySession(`${token}x`)).toBeNull();
  });

  it('rejects a token signed with a different secret', async () => {
    const token = await signSession('p_123');
    process.env.JWT_SECRET = 'a-completely-different-secret-value-32bytes';
    expect(await verifySession(token)).toBeNull();
  });

  it('rejects garbage without throwing', async () => {
    expect(await verifySession('not-a-jwt')).toBeNull();
  });

  it('builds a hardened cookie', () => {
    const cookie = sessionCookie('abc');
    expect(cookie).toContain('session=abc');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Max-Age=2592000'); // 30 days
    expect(cookie).toContain('Path=/');
  });

  it('clears the cookie with an immediate expiry', () => {
    expect(clearCookie()).toContain('Max-Age=0');
  });
});
```

`api/tests/infra/auth.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PlayerDoc } from '../../src/domain/types.js';

const read = vi.fn();
vi.mock('../../src/infra/cosmos.js', () => ({
  containers: { players: { item: () => ({ read }) } },
}));

import { requirePlayer, requireApproved, requireAdmin, requireCronSecret } from '../../src/infra/auth.js';
import { signSession } from '../../src/infra/jwt.js';

function request(cookie?: string, headers: Record<string, string> = {}) {
  const all = new Map(Object.entries(cookie ? { ...headers, cookie } : headers));
  return { headers: { get: (k: string) => all.get(k.toLowerCase()) ?? null } } as never;
}

const APPROVED: PlayerDoc = {
  id: 'p_1', email: 'a@example.com', name: 'A', rank: 5, categoryId: 'cat',
  status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z',
};

describe('request guards', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    process.env.JWT_SECRET = 'a-test-secret-that-is-at-least-32-bytes-long';
    process.env.CRON_SECRET = 'cron-secret';
  });

  it('rejects a request with no cookie', async () => {
    expect(await requirePlayer(request())).toEqual({ response: expect.objectContaining({ status: 401 }) });
  });

  it('resolves the player from a valid cookie', async () => {
    read.mockResolvedValue({ resource: APPROVED });
    const token = await signSession('p_1');
    expect(await requirePlayer(request(`session=${token}`))).toEqual({ player: APPROVED });
  });

  it('a successful guard is not mistaken for a response', async () => {
    // PlayerDoc has a `status` property of its own; the wrapper is what keeps a
    // successful guard from being returned to the browser as an HTTP response.
    read.mockResolvedValue({ resource: APPROVED });
    const token = await signSession('p_1');
    const result = await requirePlayer(request(`session=${token}`));
    expect('response' in result).toBe(false);
  });

  it('rejects when the player document has vanished', async () => {
    read.mockResolvedValue({ resource: undefined });
    const token = await signSession('p_1');
    expect(await requirePlayer(request(`session=${token}`)))
      .toEqual({ response: expect.objectContaining({ status: 401 }) });
  });

  it('requireApproved rejects a PENDING player with 403', async () => {
    read.mockResolvedValue({ resource: { ...APPROVED, status: 'PENDING' } });
    const token = await signSession('p_1');
    expect(await requireApproved(request(`session=${token}`)))
      .toEqual({ response: expect.objectContaining({ status: 403 }) });
  });

  it('requireApproved rejects a DEACTIVATED player', async () => {
    read.mockResolvedValue({ resource: { ...APPROVED, status: 'DEACTIVATED' } });
    const token = await signSession('p_1');
    expect(await requireApproved(request(`session=${token}`)))
      .toEqual({ response: expect.objectContaining({ status: 403 }) });
  });

  it('requireAdmin rejects an approved non-admin', async () => {
    read.mockResolvedValue({ resource: APPROVED });
    const token = await signSession('p_1');
    expect(await requireAdmin(request(`session=${token}`)))
      .toEqual({ response: expect.objectContaining({ status: 403 }) });
  });

  it('requireAdmin re-reads the document, so a revoked admin is refused immediately', async () => {
    read.mockResolvedValue({ resource: { ...APPROVED, isAdmin: false } });
    const token = await signSession('p_1'); // issued while they were an admin
    expect(await requireAdmin(request(`session=${token}`)))
      .toEqual({ response: expect.objectContaining({ status: 403 }) });
  });

  it('requireAdmin admits an admin', async () => {
    read.mockResolvedValue({ resource: { ...APPROVED, isAdmin: true } });
    const token = await signSession('p_1');
    expect(await requireAdmin(request(`session=${token}`)))
      .toMatchObject({ player: { id: 'p_1' } });
  });

  it('requireCronSecret rejects a missing or wrong header', () => {
    expect(requireCronSecret(request(undefined, {}))).toMatchObject({ status: 401 });
    expect(requireCronSecret(request(undefined, { 'x-cron-secret': 'wrong' }))).toMatchObject({ status: 401 });
  });

  it('requireCronSecret admits the right header', () => {
    expect(requireCronSecret(request(undefined, { 'x-cron-secret': 'cron-secret' }))).toBeNull();
  });
});
```

- [ ] **Step 2: Run both to verify they fail**

Run: `cd api && npx vitest run tests/infra/jwt.test.ts tests/infra/auth.test.ts`
Expected: FAIL — missing `jwt.js` and `auth.js`.

- [ ] **Step 3: Write the three infrastructure modules**

`api/src/infra/jwt.ts`:

```ts
import { SignJWT, jwtVerify } from 'jose';

const THIRTY_DAYS_SECONDS = 30 * 24 * 60 * 60;

function secret(): Uint8Array {
  const value = process.env.JWT_SECRET;
  if (!value || value.length < 32) {
    throw new Error('JWT_SECRET must be set and at least 32 characters');
  }
  return new TextEncoder().encode(value);
}

export async function signSession(playerId: string): Promise<string> {
  return new SignJWT({ sub: playerId })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${THIRTY_DAYS_SECONDS}s`)
    .sign(secret());
}

export async function verifySession(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, secret());
    return typeof payload.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

export function sessionCookie(token: string): string {
  return `session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${THIRTY_DAYS_SECONDS}`;
}

export function clearCookie(): string {
  return 'session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0';
}
```

`api/src/infra/http.ts`:

```ts
import type { HttpResponseInit } from '@azure/functions';

export function json(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponseInit {
  return { status, jsonBody: body, headers };
}

export function problem(status: number, message: string): HttpResponseInit {
  return { status, jsonBody: { error: message } };
}
```

`api/src/infra/auth.ts`:

```ts
import type { HttpRequest, HttpResponseInit } from '@azure/functions';
import { containers } from './cosmos.js';
import { verifySession } from './jwt.js';
import { problem } from './http.js';
import type { PlayerDoc } from '../domain/types.js';

function cookieValue(req: HttpRequest, name: string): string | null {
  const header = req.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

/**
 * A guard result. Deliberately a wrapper: PlayerDoc and HttpResponseInit BOTH have
 * a `status` property, so a bare union cannot be discriminated with `'status' in x`.
 */
export type Guarded = { player: PlayerDoc } | { response: HttpResponseInit };

/** Authenticated, but says nothing about approval. Use for /api/me and slot listing. */
export async function requirePlayer(req: HttpRequest): Promise<Guarded> {
  const token = cookieValue(req, 'session');
  if (!token) return { response: problem(401, 'sign in to continue') };

  const playerId = await verifySession(token);
  if (!playerId) return { response: problem(401, 'your session has expired — sign in again') };

  // Deliberately a fresh read: cookie claims are never trusted for authorisation.
  const { resource } = await containers.players.item(playerId, playerId).read<PlayerDoc>();
  if (!resource) return { response: problem(401, 'your session has expired — sign in again') };
  return { player: resource };
}

export async function requireApproved(req: HttpRequest): Promise<Guarded> {
  const auth = await requirePlayer(req);
  if ('response' in auth) return auth;
  if (auth.player.status !== 'APPROVED') {
    return { response: problem(403, 'your registration is not approved yet') };
  }
  return auth;
}

export async function requireAdmin(req: HttpRequest): Promise<Guarded> {
  const auth = await requireApproved(req);
  if ('response' in auth) return auth;
  if (!auth.player.isAdmin) return { response: problem(403, 'admin only') };
  return auth;
}

export function requireCronSecret(req: HttpRequest): HttpResponseInit | null {
  const expected = process.env.CRON_SECRET;
  if (!expected) throw new Error('CRON_SECRET must be set');
  return req.headers.get('x-cron-secret') === expected ? null : problem(401, 'unauthorised');
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd api && npx vitest run tests/infra`
Expected: PASS — 6 JWT tests plus 11 guard tests plus Task 7's 6 retry tests.

- [ ] **Step 5: Commit**

```bash
git add api/src/infra/jwt.ts api/src/infra/http.ts api/src/infra/auth.ts \
        api/tests/infra/jwt.test.ts api/tests/infra/auth.test.ts
git commit -m "feat: add session cookies and request guards that re-read the player"
```

---

## Task 10: Registration and magic-link login routes

Spec section 7. Two details carry real weight: the `emailIndex` entry is claimed
**before** the player document so a registration race cannot strand a document, and
`request-link` returns an identical 200 for unknown, rejected and deactivated
addresses so it cannot be used to enumerate club members.

**Files:**
- Create: `api/src/services/playerService.ts`, `api/src/routes/register.ts`, `api/src/routes/auth.ts`, `api/src/index.ts`
- Test: `api/tests/routes/register.test.ts`, `api/tests/routes/auth.test.ts`

**Interfaces:**
- Consumes: `containers` (Task 7), `queueEmail`/`sendNow` (Task 8), `signSession`/`sessionCookie`/`clearCookie` (Task 9), `problem`/`json` (Task 9).
- Produces:
  `registerPlayer(input: { name: string; email: string; phone?: string }): Promise<{ player: PlayerDoc } | { error: string }>`,
  `findPlayerByEmail(email: string): Promise<PlayerDoc | null>`,
  `adminEmails(): Promise<string[]>`,
  `issueMagicLink(email: string, baseUrl: string): Promise<void>`,
  `consumeMagicLink(token: string): Promise<string | null>`.

- [ ] **Step 1: Write the failing registration tests**

`api/tests/routes/register.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const emailIndexCreate = vi.fn();
const emailIndexItem = vi.fn();
const playersCreate = vi.fn();
const playersQuery = vi.fn();

vi.mock('../../src/infra/cosmos.js', () => ({
  containers: {
    emailIndex: { items: { create: emailIndexCreate }, item: emailIndexItem },
    players: { items: { create: playersCreate, query: playersQuery } },
  },
}));
const queueEmail = vi.fn();
vi.mock('../../src/infra/email.js', () => ({ queueEmail, sendNow: vi.fn() }));

import { registerPlayer } from '../../src/services/playerService.js';

describe('registerPlayer', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    process.env.ADMIN_EMAILS = 'boss@club.example';
    playersQuery.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
  });

  it('claims the email index before creating the player', async () => {
    const order: string[] = [];
    emailIndexCreate.mockImplementation(async () => { order.push('index'); });
    playersCreate.mockImplementation(async () => { order.push('player'); });

    await registerPlayer({ name: 'Asha', email: 'Asha@Example.com' });

    expect(order).toEqual(['index', 'player']);
  });

  it('lowercases the email in both documents', async () => {
    emailIndexCreate.mockResolvedValue({});
    playersCreate.mockResolvedValue({});

    await registerPlayer({ name: 'Asha', email: 'Asha@Example.COM' });

    expect(emailIndexCreate).toHaveBeenCalledWith(expect.objectContaining({ id: 'asha@example.com' }));
    expect(playersCreate).toHaveBeenCalledWith(expect.objectContaining({ email: 'asha@example.com' }));
  });

  it('rejects a duplicate registration without creating a player', async () => {
    emailIndexCreate.mockRejectedValue(Object.assign(new Error('conflict'), { code: 409 }));

    const result = await registerPlayer({ name: 'Asha', email: 'asha@example.com' });

    expect(result).toEqual({ error: 'that email address is already registered' });
    expect(playersCreate).not.toHaveBeenCalled();
  });

  it('releases the claimed index when creating the player fails', async () => {
    const del = vi.fn().mockResolvedValue({});
    emailIndexCreate.mockResolvedValue({});
    emailIndexItem.mockReturnValue({ delete: del });
    playersCreate.mockRejectedValue(new Error('cosmos down'));

    await expect(registerPlayer({ name: 'Asha', email: 'asha@example.com' })).rejects.toThrow('cosmos down');
    expect(del).toHaveBeenCalled();
  });

  it('creates a PENDING player with no rank', async () => {
    emailIndexCreate.mockResolvedValue({});
    playersCreate.mockResolvedValue({});

    const result = await registerPlayer({ name: 'Asha', email: 'asha@example.com' });

    expect(result).toMatchObject({ player: { status: 'PENDING', rank: null, isAdmin: false } });
  });

  it('auto-approves a bootstrap admin address', async () => {
    emailIndexCreate.mockResolvedValue({});
    playersCreate.mockResolvedValue({});

    const result = await registerPlayer({ name: 'Boss', email: 'boss@club.example' });

    expect(result).toMatchObject({ player: { status: 'APPROVED', isAdmin: true } });
  });

  it('queues an admin notification and a player acknowledgement', async () => {
    emailIndexCreate.mockResolvedValue({});
    playersCreate.mockResolvedValue({});
    playersQuery.mockReturnValue({ fetchAll: async () => ({ resources: [{ email: 'admin@club.example' }] }) });

    await registerPlayer({ name: 'Asha', email: 'asha@example.com' });

    expect(queueEmail).toHaveBeenCalledWith('asha@example.com', 'REGISTRATION_RECEIVED', expect.anything());
    expect(queueEmail).toHaveBeenCalledWith('admin@club.example', 'REGISTRATION_PENDING', expect.anything());
  });
});
```

- [ ] **Step 2: Write the failing magic-link tests**

`api/tests/routes/auth.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const tokenCreate = vi.fn();
const tokenItem = vi.fn();
const tokenUpsert = vi.fn();
const playersItem = vi.fn();
const indexItem = vi.fn();

vi.mock('../../src/infra/cosmos.js', () => ({
  containers: {
    authTokens: { items: { create: tokenCreate, upsert: tokenUpsert }, item: tokenItem },
    players: { item: playersItem },
    emailIndex: { item: indexItem },
  },
}));
const sendNow = vi.fn();
vi.mock('../../src/infra/email.js', () => ({ sendNow, queueEmail: vi.fn() }));

import { issueMagicLink, consumeMagicLink } from '../../src/services/playerService.js';

const APPROVED = { id: 'p_1', email: 'a@example.com', status: 'APPROVED' };

function indexHit(playerId: string | null) {
  indexItem.mockReturnValue({
    read: async () => ({ resource: playerId ? { playerId } : undefined }),
  });
}

describe('issueMagicLink', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    tokenItem.mockReturnValue({ read: async () => ({ resource: undefined }), delete: vi.fn() });
    tokenUpsert.mockResolvedValue({});
    tokenCreate.mockResolvedValue({});
  });

  it('sends a link to an approved player', async () => {
    indexHit('p_1');
    playersItem.mockReturnValue({ read: async () => ({ resource: APPROVED }) });

    await issueMagicLink('a@example.com', 'https://club.example');

    expect(sendNow).toHaveBeenCalledWith('a@example.com', 'MAGIC_LINK',
      expect.objectContaining({ url: expect.stringContaining('https://club.example/api/auth/callback?token=') }));
  });

  it('sends a link to a PENDING player, who may sign in but not book', async () => {
    indexHit('p_1');
    playersItem.mockReturnValue({ read: async () => ({ resource: { ...APPROVED, status: 'PENDING' } }) });
    await issueMagicLink('a@example.com', 'https://club.example');
    expect(sendNow).toHaveBeenCalled();
  });

  it('sends nothing for an unknown address', async () => {
    indexHit(null);
    await issueMagicLink('nobody@example.com', 'https://club.example');
    expect(sendNow).not.toHaveBeenCalled();
  });

  it('sends nothing for a REJECTED or DEACTIVATED player', async () => {
    for (const status of ['REJECTED', 'DEACTIVATED']) {
      vi.resetAllMocks();
      tokenItem.mockReturnValue({ read: async () => ({ resource: undefined }), delete: vi.fn() });
      tokenUpsert.mockResolvedValue({});
      indexHit('p_1');
      playersItem.mockReturnValue({ read: async () => ({ resource: { ...APPROVED, status } }) });
      await issueMagicLink('a@example.com', 'https://club.example');
      expect(sendNow).not.toHaveBeenCalled();
    }
  });

  it('stores only the hash of the token, never the token itself', async () => {
    indexHit('p_1');
    playersItem.mockReturnValue({ read: async () => ({ resource: APPROVED }) });

    await issueMagicLink('a@example.com', 'https://club.example');

    const stored = tokenCreate.mock.calls[0]![0] as { id: string; ttl: number };
    const sentUrl = sendNow.mock.calls[0]![2].url as string;
    const rawToken = new URL(sentUrl).searchParams.get('token')!;
    expect(stored.id).not.toBe(rawToken);
    expect(stored.id).toHaveLength(64); // sha256 hex
    expect(stored.ttl).toBe(900);
  });

  it('refuses a sixth link request in the same hour', async () => {
    indexHit('p_1');
    playersItem.mockReturnValue({ read: async () => ({ resource: APPROVED }) });
    tokenItem.mockReturnValue({ read: async () => ({ resource: { count: 5 } }), delete: vi.fn() });

    await issueMagicLink('a@example.com', 'https://club.example');

    expect(sendNow).not.toHaveBeenCalled();
  });
});

describe('consumeMagicLink', () => {
  beforeEach(() => vi.resetAllMocks());

  it('returns the player id and deletes the token', async () => {
    const del = vi.fn().mockResolvedValue({});
    tokenItem.mockReturnValue({ read: async () => ({ resource: { playerId: 'p_1' } }), delete: del });

    expect(await consumeMagicLink('raw-token')).toBe('p_1');
    expect(del).toHaveBeenCalled();
  });

  it('returns null for an unknown, expired or already-used token', async () => {
    tokenItem.mockReturnValue({ read: async () => ({ resource: undefined }), delete: vi.fn() });
    expect(await consumeMagicLink('raw-token')).toBeNull();
  });
});
```

- [ ] **Step 3: Run both to verify they fail**

Run: `cd api && npx vitest run tests/routes`
Expected: FAIL — `Cannot find module '../../src/services/playerService.js'`.

- [ ] **Step 4: Write the player service**

`api/src/services/playerService.ts`:

```ts
import { createHash, randomBytes } from 'node:crypto';
import { containers } from '../infra/cosmos.js';
import { queueEmail, sendNow } from '../infra/email.js';
import type { EmailIndexDoc, PlayerDoc } from '../domain/types.js';

const TOKEN_TTL_SECONDS = 900;
const RATE_LIMIT_PER_HOUR = 5;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const normalise = (email: string): string => email.trim().toLowerCase();

function bootstrapAdmins(): string[] {
  return (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => normalise(e))
    .filter((e) => e.length > 0);
}

export async function adminEmails(): Promise<string[]> {
  const { resources } = await containers.players.items.query<{ email: string }>({
    query: 'SELECT c.email FROM c WHERE c.isAdmin = true AND c.status = "APPROVED"',
  }).fetchAll();
  return resources.map((r) => r.email);
}

export async function findPlayerByEmail(email: string): Promise<PlayerDoc | null> {
  const key = normalise(email);
  const { resource: index } = await containers.emailIndex.item(key, key).read<EmailIndexDoc>();
  if (!index) return null;
  const { resource } = await containers.players.item(index.playerId, index.playerId).read<PlayerDoc>();
  return resource ?? null;
}

export async function registerPlayer(input: {
  name: string;
  email: string;
  phone?: string;
}): Promise<{ player: PlayerDoc } | { error: string }> {
  const email = normalise(input.email);
  const playerId = `p_${crypto.randomUUID()}`;

  // Claim the address FIRST. Two simultaneous registrations then have exactly one
  // winner, and the loser fails before it has written anything to clean up.
  try {
    await containers.emailIndex.items.create<EmailIndexDoc>({ id: email, email, playerId });
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: number }).code === 409) {
      return { error: 'that email address is already registered' };
    }
    throw error;
  }

  const isBootstrapAdmin = bootstrapAdmins().includes(email);
  const now = new Date().toISOString();
  const player: PlayerDoc = {
    id: playerId,
    email,
    name: input.name.trim(),
    ...(input.phone ? { phone: input.phone.trim() } : {}),
    rank: null,
    categoryId: null,
    status: isBootstrapAdmin ? 'APPROVED' : 'PENDING',
    isAdmin: isBootstrapAdmin,
    createdAt: now,
    ...(isBootstrapAdmin ? { approvedAt: now, approvedBy: 'bootstrap' } : {}),
  };

  try {
    await containers.players.items.create(player);
  } catch (error) {
    // Release the claimed address so the player can try again.
    await containers.emailIndex.item(email, email).delete().catch(() => undefined);
    throw error;
  }

  await queueEmail(email, 'REGISTRATION_RECEIVED', { name: player.name });
  if (!isBootstrapAdmin) {
    for (const admin of await adminEmails()) {
      await queueEmail(admin, 'REGISTRATION_PENDING', { name: player.name });
    }
  }

  return { player };
}

async function rateLimited(email: string): Promise<boolean> {
  const bucket = `rl_${sha256(email)}_${Math.floor(Date.now() / 3_600_000)}`;
  const { resource } = await containers.authTokens.item(bucket, bucket).read<{ count: number }>();
  const count = (resource?.count ?? 0) + 1;
  await containers.authTokens.items.upsert({ id: bucket, count, ttl: 3600 });
  return count > RATE_LIMIT_PER_HOUR;
}

/**
 * Send a sign-in link if — and only if — the address belongs to a player who is
 * allowed in. The caller always reports success regardless, so this endpoint
 * cannot be used to discover who is a member.
 */
export async function issueMagicLink(email: string, baseUrl: string): Promise<void> {
  const key = normalise(email);
  const player = await findPlayerByEmail(key);
  if (!player) return;
  if (player.status !== 'APPROVED' && player.status !== 'PENDING') return;
  if (await rateLimited(key)) return;

  const raw = randomBytes(32).toString('base64url');
  await containers.authTokens.items.create({
    id: sha256(raw),
    playerId: player.id,
    ttl: TOKEN_TTL_SECONDS,
  });

  await sendNow(player.email, 'MAGIC_LINK', {
    url: `${baseUrl}/api/auth/callback?token=${raw}`,
  });
}

/** Exchange a raw token for a player id, consuming it so it cannot be reused. */
export async function consumeMagicLink(raw: string): Promise<string | null> {
  const id = sha256(raw);
  const { resource } = await containers.authTokens.item(id, id).read<{ playerId: string }>();
  if (!resource) return null;
  await containers.authTokens.item(id, id).delete().catch(() => undefined);
  return resource.playerId;
}
```

- [ ] **Step 5: Write the routes and the app entry point**

`api/src/routes/register.ts`:

```ts
import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { registerPlayer } from '../services/playerService.js';
import { json, problem } from '../infra/http.js';

export async function register(req: HttpRequest): Promise<HttpResponseInit> {
  const body = (await req.json().catch(() => null)) as
    { name?: string; email?: string; phone?: string } | null;

  if (!body?.name?.trim()) return problem(400, 'name is required');
  if (!body.email?.includes('@')) return problem(400, 'a valid email address is required');

  const result = await registerPlayer({
    name: body.name,
    email: body.email,
    ...(body.phone ? { phone: body.phone } : {}),
  });
  if ('error' in result) return problem(409, result.error);

  return json(201, { status: result.player.status });
}

app.http('register', { methods: ['POST'], route: 'register', authLevel: 'anonymous', handler: register });
```

`api/src/routes/auth.ts`:

```ts
import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { consumeMagicLink, issueMagicLink } from '../services/playerService.js';
import { clearCookie, sessionCookie, signSession } from '../infra/jwt.js';
import { json, problem } from '../infra/http.js';

function baseUrl(): string {
  const value = process.env.PUBLIC_BASE_URL;
  if (!value) throw new Error('PUBLIC_BASE_URL must be set');
  return value.replace(/\/$/, '');
}

export async function requestLink(req: HttpRequest): Promise<HttpResponseInit> {
  const body = (await req.json().catch(() => null)) as { email?: string } | null;
  if (body?.email?.includes('@')) {
    await issueMagicLink(body.email, baseUrl());
  }
  // Always the same answer, so the endpoint cannot enumerate members.
  return json(200, { sent: true });
}

export async function callback(req: HttpRequest): Promise<HttpResponseInit> {
  const token = new URL(req.url).searchParams.get('token');
  if (!token) return { status: 302, headers: { Location: `${baseUrl()}/sign-in?error=missing` } };

  const playerId = await consumeMagicLink(token);
  if (!playerId) {
    return { status: 302, headers: { Location: `${baseUrl()}/sign-in?error=expired` } };
  }

  return {
    status: 302,
    headers: { Location: `${baseUrl()}/`, 'Set-Cookie': sessionCookie(await signSession(playerId)) },
  };
}

export async function logout(): Promise<HttpResponseInit> {
  return { status: 200, jsonBody: { ok: true }, headers: { 'Set-Cookie': clearCookie() } };
}

app.http('requestLink', { methods: ['POST'], route: 'auth/request-link', authLevel: 'anonymous', handler: requestLink });
app.http('authCallback', { methods: ['GET'], route: 'auth/callback', authLevel: 'anonymous', handler: callback });
app.http('logout', { methods: ['POST'], route: 'auth/logout', authLevel: 'anonymous', handler: logout });
```

`api/src/index.ts`:

```ts
import './routes/register.js';
import './routes/auth.js';
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `cd api && npx vitest run tests/routes && npx tsc --noEmit`
Expected: PASS — 7 registration tests and 8 auth tests, and the type check is clean.

- [ ] **Step 7: Commit**

```bash
git add api/src/services/playerService.ts api/src/routes/register.ts api/src/routes/auth.ts \
        api/src/index.ts api/tests/routes/register.test.ts api/tests/routes/auth.test.ts
git commit -m "feat: add registration and magic-link login with enumeration-safe responses"
```

---

## Task 11: Slot service — persistence, reconcile, and the emails that follow

Spec sections 6.3, 9 and 11. This is the seam between the pure domain and the
world: it runs a transition inside the ETag loop, then turns `ReconcileResult` into
exactly the emails the spec requires — and only for players who actually changed.

**Files:**
- Create: `api/src/services/slotService.ts`
- Test: `api/tests/services/slotService.test.ts`

**Interfaces:**
- Consumes: `readSlot`/`writeSlot`/`withEtagRetry` (Task 7), `reconcile`/`applyBooking`/`applyWithdrawal`/`applyRemoval`/`waitlistPosition` (Tasks 5–6), `queueEmail` (Task 8), `containers` (Task 7).
- Produces:
  ```ts
  interface QueuedEmail { to: string; template: TemplateId; payload: Record<string, unknown> }
  interface Effects { emails: QueuedEmail[] }

  loadPlayers(ids: string[]): Promise<Map<string, PlayerDoc>>
  rankLookup(players: Map<string, PlayerDoc>): RankOf
  effectsFor(before: SlotDoc, result: ReconcileResult,
             players: Map<string, PlayerDoc>, admins?: string[]): Effects
  mutateSlot(slotId: string,
             transition: (slot: SlotDoc, rankOf: RankOf) => { slot: SlotDoc } | { error: string },
             options?: ReconcileOptions, now?: Date): Promise<{ slot: SlotDoc } | { error: string }>
  bookSlot(slotId: string, player: PlayerDoc, now: Date):
    Promise<{ status: 'CONFIRMED' | 'WAITLISTED'; position: number | null } | { error: string }>
  withdrawFromSlot(slotId: string, player: PlayerDoc, now: Date): Promise<{ ok: true } | { error: string }>
  removeFromSlot(slotId: string, target: PlayerDoc, adminId: string, now: Date):
    Promise<{ ok: true } | { error: string }>
  ```
  `bookSlot` and friends take the whole `PlayerDoc`, not an id, because they need
  the player's email address to queue the acknowledgement.

- [ ] **Step 1: Write the failing tests**

`api/tests/services/slotService.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { effectsFor } from '../../src/services/slotService.js';
import { reconcile } from '../../src/domain/booking.js';
import type { BookingEntry, PlayerDoc, SlotDoc } from '../../src/domain/types.js';

const NOW = new Date('2026-09-07T10:00:00.000Z');
const AFTER_CUTOFF = new Date('2026-09-08T10:00:00.000Z');

const NAMES = ['asha', 'cy', 'eve', 'gus', 'ivy', 'jo', 'hal', 'fay', 'di', 'ben', 'kip', 'lu'];
const RANKS: Record<string, number> = {
  asha: 2, cy: 3, eve: 10, gus: 12, ivy: 15,
  jo: 60, hal: 65, fay: 70, di: 75, ben: 80, kip: 5, lu: 72,
};

const players = new Map<string, PlayerDoc>(NAMES.map((id) => [id, {
  id, email: `${id}@example.com`, name: id.toUpperCase(), rank: RANKS[id]!,
  categoryId: 'cat', status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z',
}]));
const rankOf = (id: string): number => RANKS[id] ?? 100;

function booking(playerId: string, minute: number, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId, bookedAt: `2026-09-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
    status: 'CONFIRMED', court: null, pinned: false, withdrawnAt: null, removedBy: null, ...over,
  };
}

function slot(bookings: BookingEntry[], over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 's1', venueId: 'venue-a', venueName: 'Venue A',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
    status: 'OPEN', allocatedAt: null, courtsReleased: 0, bookings, ...over,
  };
}

const TEN = NAMES.slice(0, 10);

describe('effectsFor', () => {
  it('emails every confirmed player their court when a slot is allocated', () => {
    const before = slot(TEN.map((id, i) => booking(id, i)));
    const result = reconcile(before, rankOf, NOW);
    const { emails } = effectsFor(before, result, players);

    const allocated = emails.filter((e) => e.template === 'SLOT_ALLOCATED');
    expect(allocated).toHaveLength(10);
    const asha = allocated.find((e) => e.to === 'asha@example.com')!;
    expect(asha.payload.court).toBe(1);
    // Court-mates are named, and the player is not listed among them.
    expect(asha.payload.courtMates).toEqual(expect.arrayContaining([expect.stringContaining('CY')]));
    expect(JSON.stringify(asha.payload.courtMates)).not.toContain('ASHA');
  });

  it('sends nothing to a player whose court did not change', () => {
    const before = slot(
      TEN.map((id, i) => booking(id, i, { court: i < 5 ? 1 : 2 })),
      { status: 'ALLOCATED', allocatedAt: NOW.toISOString() },
    );
    const result = reconcile(before, rankOf, NOW);
    expect(effectsFor(before, result, players).emails).toEqual([]);
  });

  it('sends COURT_CHANGED only to players who moved', () => {
    // Start from a deliberately wrong arrangement so re-allocation moves people.
    const before = slot(
      TEN.map((id, i) => booking(id, i, { court: i % 2 === 0 ? 1 : 2 })),
      { status: 'ALLOCATED', allocatedAt: NOW.toISOString() },
    );
    const result = reconcile(before, rankOf, NOW);
    const changed = effectsFor(before, result, players).emails
      .filter((e) => e.template === 'COURT_CHANGED');

    expect(changed.length).toBeGreaterThan(0);
    expect(changed.length).toBeLessThan(10);
  });

  it('emails a promoted player WAITLIST_PROMOTED rather than COURT_CHANGED', () => {
    const bookings = [
      ...TEN.filter((id) => id !== 'ivy').map((id, i) => booking(id, i)),
      booking('ivy', 4, { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T10:00:00.000Z' }),
      booking('lu', 20, { status: 'WAITLISTED' }),
      booking('kip', 21, { status: 'WAITLISTED' }),
    ];
    const before = slot(bookings, { status: 'ALLOCATED' });
    const result = reconcile(before, rankOf, NOW);
    const emails = effectsFor(before, result, players).emails;

    expect(result.promoted).toEqual(['kip']);
    expect(emails.find((e) => e.to === 'kip@example.com')!.template).toBe('WAITLIST_PROMOTED');
    expect(emails.some((e) => e.to === 'lu@example.com')).toBe(false);
  });

  it('tells the admins when courts are released', () => {
    const before = slot(TEN.slice(0, 5).map((id, i) => booking(id, i)), { courtCount: 3 });
    const result = reconcile(before, rankOf, AFTER_CUTOFF);
    const released = effectsFor(before, result, players, ['admin@club.example']).emails
      .filter((e) => e.template === 'COURTS_RELEASED');

    expect(released).toHaveLength(1);
    expect(released[0]!.payload).toMatchObject({ released: 2, remaining: 1 });
  });

  it('tells the admins when a slot is under strength, and tells players nothing yet', () => {
    const before = slot(TEN.slice(0, 3).map((id, i) => booking(id, i)));
    const result = reconcile(before, rankOf, AFTER_CUTOFF);
    const emails = effectsFor(before, result, players, ['admin@club.example']).emails;

    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({ to: 'admin@club.example', template: 'SLOT_UNDER_STRENGTH' });
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd api && npx vitest run tests/services/slotService.test.ts`
Expected: FAIL — `Cannot find module '../../src/services/slotService.js'`.

- [ ] **Step 3: Write the slot service**

`api/src/services/slotService.ts`:

```ts
import { containers, readSlot, withEtagRetry, writeSlot } from '../infra/cosmos.js';
import { queueEmail } from '../infra/email.js';
import type { TemplateId } from '../emails/templates.js';
import {
  applyBooking, applyRemoval, applyWithdrawal, confirmedOf, reconcile, waitlistPosition,
  type RankOf, type ReconcileOptions, type ReconcileResult,
} from '../domain/booking.js';
import type { PlayerDoc, SlotDoc } from '../domain/types.js';
import { adminEmails } from './playerService.js';

export interface QueuedEmail {
  to: string;
  template: TemplateId;
  payload: Record<string, unknown>;
}
export interface Effects { emails: QueuedEmail[] }

export async function loadPlayers(ids: string[]): Promise<Map<string, PlayerDoc>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const { resources } = await containers.players.items.query<PlayerDoc>({
    query: 'SELECT * FROM c WHERE ARRAY_CONTAINS(@ids, c.id)',
    parameters: [{ name: '@ids', value: unique }],
  }).fetchAll();
  return new Map(resources.map((p) => [p.id, p]));
}

/** Unranked players sort last; the admin sets a rank at approval so this is a safety net. */
export function rankLookup(players: Map<string, PlayerDoc>): RankOf {
  return (playerId) => players.get(playerId)?.rank ?? Number.MAX_SAFE_INTEGER;
}

function describe(slot: SlotDoc): Record<string, unknown> {
  return { venueName: slot.venueName, startsAt: slot.startsAt };
}

function courtMates(slot: SlotDoc, playerId: string, court: number, players: Map<string, PlayerDoc>): string[] {
  return slot.bookings
    .filter((b) => b.status === 'CONFIRMED' && b.court === court && b.playerId !== playerId)
    .map((b) => players.get(b.playerId))
    .filter((p): p is PlayerDoc => p !== undefined)
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
    .map((p) => `${p.name} (rank ${p.rank ?? '—'})`);
}

/**
 * Turn a reconcile into the emails the spec requires — and no others. A player
 * whose court did not change hears nothing, which is what keeps the club inside
 * Brevo's 300/day allowance.
 */
export function effectsFor(
  before: SlotDoc,
  result: ReconcileResult,
  players: Map<string, PlayerDoc>,
  admins: string[] = [],
): Effects {
  const emails: QueuedEmail[] = [];
  const after = result.slot;

  if (result.underStrength) {
    for (const admin of admins) {
      emails.push({
        to: admin, template: 'SLOT_UNDER_STRENGTH',
        payload: { ...describe(after), confirmed: confirmedOf(after).length, minPerCourt: after.minPerCourt },
      });
    }
    return { emails };
  }

  const firstAllocation = before.status !== 'ALLOCATED' && after.status === 'ALLOCATED';
  const promoted = new Set(result.promoted);
  const moved = new Map(result.courtChanges.map((c) => [c.playerId, c.to]));

  for (const booking of after.bookings) {
    if (booking.status !== 'CONFIRMED' || booking.court === null) continue;
    const player = players.get(booking.playerId);
    if (!player) continue;

    const payload = {
      ...describe(after),
      court: booking.court,
      courtMates: courtMates(after, booking.playerId, booking.court, players),
    };

    if (promoted.has(booking.playerId)) {
      emails.push({ to: player.email, template: 'WAITLIST_PROMOTED', payload });
    } else if (firstAllocation) {
      emails.push({ to: player.email, template: 'SLOT_ALLOCATED', payload });
    } else if (moved.has(booking.playerId)) {
      emails.push({ to: player.email, template: 'COURT_CHANGED', payload });
    }
  }

  if (result.released > 0) {
    for (const admin of admins) {
      emails.push({
        to: admin, template: 'COURTS_RELEASED',
        payload: { ...describe(after), released: result.released, remaining: after.courtCount },
      });
    }
  }

  return { emails };
}

/**
 * Read the slot, apply a pure transition, reconcile, write under If-Match, and only
 * then queue the resulting emails. State commits first, always: a Brevo outage must
 * never roll a booking back.
 */
export async function mutateSlot(
  slotId: string,
  transition: (slot: SlotDoc, rankOf: RankOf) => { slot: SlotDoc } | { error: string },
  options: ReconcileOptions = {},
  now: Date = new Date(),
): Promise<{ slot: SlotDoc } | { error: string }> {
  const existing = await readSlot(slotId);
  if (!existing) return { error: 'slot not found' };

  const players = await loadPlayers(existing.bookings.map((b) => b.playerId));
  const rankOf = rankLookup(players);

  let before: SlotDoc = existing;
  let reconciled: ReconcileResult | null = null;

  const written = await withEtagRetry<SlotDoc>(
    async () => {
      const doc = await readSlot(slotId);
      return doc ? { doc } : null;
    },
    (doc) => {
      before = doc;
      const applied = transition(doc, rankOf);
      if ('error' in applied) return applied;
      reconciled = reconcile(applied.slot, rankOf, now, options);
      return reconciled.slot;
    },
    (doc, etag) => writeSlot(doc, etag),
  );

  if ('error' in written) return written;
  if (reconciled === null) return { slot: written.doc };

  const withNewcomers = await loadPlayers(written.doc.bookings.map((b) => b.playerId));
  const { emails } = effectsFor(before, reconciled, withNewcomers, await adminEmails());
  for (const mail of emails) {
    await queueEmail(mail.to, mail.template, mail.payload);
  }

  return { slot: written.doc };
}

export async function bookSlot(
  slotId: string,
  player: PlayerDoc,
  now: Date,
): Promise<{ status: 'CONFIRMED' | 'WAITLISTED'; position: number | null } | { error: string }> {
  let outcome: 'CONFIRMED' | 'WAITLISTED' = 'CONFIRMED';

  const result = await mutateSlot(slotId, (slot) => {
    const applied = applyBooking(slot, player.id, now);
    if ('error' in applied) return applied;
    outcome = applied.status;
    return { slot: applied.slot };
  }, {}, now);

  if ('error' in result) return result;

  const position = waitlistPosition(result.slot, player.id);
  await queueEmail(player.email, 'BOOKING_ACK', {
    venueName: result.slot.venueName, startsAt: result.slot.startsAt,
    status: outcome, position: position ?? 0,
  });
  return { status: outcome, position };
}

export async function withdrawFromSlot(
  slotId: string,
  player: PlayerDoc,
  now: Date,
): Promise<{ ok: true } | { error: string }> {
  const result = await mutateSlot(slotId, (slot) => applyWithdrawal(slot, player.id, now), {}, now);
  if ('error' in result) return result;

  await queueEmail(player.email, 'WITHDRAWAL_CONFIRMED', {
    venueName: result.slot.venueName, startsAt: result.slot.startsAt,
  });
  return { ok: true };
}

export async function removeFromSlot(
  slotId: string,
  target: PlayerDoc,
  adminId: string,
  now: Date,
): Promise<{ ok: true } | { error: string }> {
  const result = await mutateSlot(slotId, (slot) => applyRemoval(slot, target.id, adminId, now), {}, now);
  if ('error' in result) return result;

  await queueEmail(target.email, 'REMOVED_BY_ADMIN', {
    venueName: result.slot.venueName, startsAt: result.slot.startsAt,
  });
  return { ok: true };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd api && npx vitest run tests/services/slotService.test.ts`
Expected: PASS — 6 tests.

- [ ] **Step 5: Commit**

```bash
git add api/src/services/slotService.ts api/tests/services/slotService.test.ts
git commit -m "feat: add slot service turning reconcile results into targeted emails"
```

---

## Task 12: Player-facing slot and booking routes

Spec section 8, player table.

**Files:**
- Create: `api/src/routes/slots.ts`, `api/src/routes/bookings.ts`
- Modify: `api/src/index.ts`
- Test: `api/tests/routes/slots.test.ts`

**Interfaces:**
- Consumes: `requirePlayer`/`requireApproved` (Task 9), `bookSlot`/`withdrawFromSlot`/`loadPlayers` (Task 11), `capacityOf` (Task 1), `confirmedOf`/`waitlistOf`/`waitlistPosition` (Task 5).
- Produces:
  `slotSummary(slot: SlotDoc): { id, venueName, startsAt, endsAt, capacity, confirmed, waiting, status, cutoffAt }`,
  `slotDetailFor(slot: SlotDoc, viewer: PlayerDoc, players: Map<string, PlayerDoc>): object` — includes `yourCourt`, `yourStatus`, `courtMates`, `waitlistPosition`, and for admins the full roster.

- [ ] **Step 1: Write the failing tests**

`api/tests/routes/slots.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { slotSummary, slotDetailFor } from '../../src/routes/slots.js';
import type { BookingEntry, PlayerDoc, SlotDoc } from '../../src/domain/types.js';

function booking(playerId: string, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId, bookedAt: '2026-09-01T10:00:00.000Z', status: 'CONFIRMED',
    court: null, pinned: false, withdrawnAt: null, removedBy: null, ...over,
  };
}

const slot: SlotDoc = {
  id: 's1', venueId: 'venue-a', venueName: 'Venue A',
  startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
  courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
  status: 'ALLOCATED', allocatedAt: '2026-09-05T00:00:00.000Z', courtsReleased: 0,
  bookings: [
    booking('a', { court: 1 }), booking('b', { court: 1 }),
    booking('c', { court: 2 }), booking('w', { status: 'WAITLISTED' }),
    booking('gone', { status: 'WITHDRAWN', withdrawnAt: '2026-09-02T00:00:00.000Z' }),
  ],
};

function player(id: string, over: Partial<PlayerDoc> = {}): PlayerDoc {
  return {
    id, email: `${id}@example.com`, name: id.toUpperCase(), rank: 10, categoryId: 'cat',
    status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z', ...over,
  };
}

const players = new Map(['a', 'b', 'c', 'w'].map((id) => [id, player(id)]));

describe('slotSummary', () => {
  it('counts live bookings and exposes the derived capacity and cutoff', () => {
    expect(slotSummary(slot)).toEqual({
      id: 's1', venueName: 'Venue A',
      startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
      capacity: 10, confirmed: 3, waiting: 1, status: 'ALLOCATED',
      cutoffAt: '2026-09-07T18:00:00.000Z',
    });
  });
});

describe('slotDetailFor', () => {
  it('shows a confirmed player their court and their court-mates only', () => {
    const detail = slotDetailFor(slot, player('a'), players) as Record<string, unknown>;
    expect(detail.yourStatus).toBe('CONFIRMED');
    expect(detail.yourCourt).toBe(1);
    expect(detail.courtMates).toEqual(['B (rank 10)']);
    expect(detail.roster).toBeUndefined();
  });

  it('shows a waitlisted player their position and no court', () => {
    const detail = slotDetailFor(slot, player('w'), players) as Record<string, unknown>;
    expect(detail.yourStatus).toBe('WAITLISTED');
    expect(detail.yourCourt).toBeNull();
    expect(detail.waitlistPosition).toBe(1);
    expect(detail.courtMates).toEqual([]);
  });

  it('shows a player with no booking a bookable slot', () => {
    const detail = slotDetailFor(slot, player('nobody'), players) as Record<string, unknown>;
    expect(detail.yourStatus).toBeNull();
    expect(detail.courtMates).toEqual([]);
  });

  it('gives an admin the full roster including the waiting list', () => {
    const detail = slotDetailFor(slot, player('boss', { isAdmin: true }), players) as
      Record<string, unknown>;
    const roster = detail.roster as Array<{ playerId: string }>;
    expect(roster.map((r) => r.playerId)).toEqual(['a', 'b', 'c', 'w']);
  });

  it('never leaks another court to a non-admin', () => {
    const detail = slotDetailFor(slot, player('a'), players) as Record<string, unknown>;
    expect(JSON.stringify(detail)).not.toContain('"C"');
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd api && npx vitest run tests/routes/slots.test.ts`
Expected: FAIL — `Cannot find module '../../src/routes/slots.js'`.

- [ ] **Step 3: Write the slot routes**

`api/src/routes/slots.ts`:

```ts
import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { containers, readSlot } from '../infra/cosmos.js';
import { requireApproved, requirePlayer } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import { capacityOf, cutoffAt } from '../domain/rules.js';
import { confirmedOf, waitlistOf, waitlistPosition } from '../domain/booking.js';
import { loadPlayers } from '../services/slotService.js';
import type { PlayerDoc, SlotDoc } from '../domain/types.js';

export function slotSummary(slot: SlotDoc) {
  return {
    id: slot.id,
    venueName: slot.venueName,
    startsAt: slot.startsAt,
    endsAt: slot.endsAt,
    capacity: capacityOf(slot),
    confirmed: confirmedOf(slot).length,
    waiting: waitlistOf(slot).length,
    status: slot.status,
    cutoffAt: cutoffAt(slot),
  };
}

export function slotDetailFor(slot: SlotDoc, viewer: PlayerDoc, players: Map<string, PlayerDoc>) {
  const mine = slot.bookings.find(
    (b) => b.playerId === viewer.id && (b.status === 'CONFIRMED' || b.status === 'WAITLISTED'),
  );

  const mates = mine?.court
    ? slot.bookings
        .filter((b) => b.status === 'CONFIRMED' && b.court === mine.court && b.playerId !== viewer.id)
        .map((b) => players.get(b.playerId))
        .filter((p): p is PlayerDoc => p !== undefined)
        .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
        .map((p) => `${p.name} (rank ${p.rank ?? '—'})`)
    : [];

  const base = {
    ...slotSummary(slot),
    courtCount: slot.courtCount,
    maxPerCourt: slot.maxPerCourt,
    minPerCourt: slot.minPerCourt,
    courtsReleased: slot.courtsReleased,
    yourStatus: mine?.status ?? null,
    yourCourt: mine?.court ?? null,
    waitlistPosition: waitlistPosition(slot, viewer.id),
    courtMates: mates,
  };

  if (!viewer.isAdmin) return base;

  return {
    ...base,
    roster: slot.bookings
      .filter((b) => b.status === 'CONFIRMED' || b.status === 'WAITLISTED')
      .map((b) => ({
        playerId: b.playerId,
        name: players.get(b.playerId)?.name ?? b.playerId,
        rank: players.get(b.playerId)?.rank ?? null,
        status: b.status,
        court: b.court,
        pinned: b.pinned,
        bookedAt: b.bookedAt,
      })),
  };
}

export async function listSlots(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requirePlayer(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: 'SELECT * FROM c WHERE c.endsAt >= @now AND c.status != "CANCELLED" ORDER BY c.startsAt ASC',
    parameters: [{ name: '@now', value: new Date().toISOString() }],
  }).fetchAll();

  return json(200, { slots: resources.map(slotSummary) });
}

export async function getSlot(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requirePlayer(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const slot = await readSlot(req.params.id ?? '');
  if (!slot) return problem(404, 'slot not found');

  const players = await loadPlayers(slot.bookings.map((b) => b.playerId));
  return json(200, slotDetailFor(slot, who, players));
}

export async function myBookings(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireApproved(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: 'SELECT * FROM c WHERE c.endsAt >= @now ORDER BY c.startsAt ASC',
    parameters: [{ name: '@now', value: new Date().toISOString() }],
  }).fetchAll();

  const mine = resources
    .map((slot) => ({
      slot,
      booking: slot.bookings.find(
        (b) => b.playerId === who.id && (b.status === 'CONFIRMED' || b.status === 'WAITLISTED'),
      ),
    }))
    .filter((row) => row.booking !== undefined)
    .map((row) => ({
      ...slotSummary(row.slot),
      yourStatus: row.booking!.status,
      yourCourt: row.booking!.court,
      waitlistPosition: waitlistPosition(row.slot, who.id),
    }));

  return json(200, { bookings: mine });
}

app.http('listSlots', { methods: ['GET'], route: 'slots', authLevel: 'anonymous', handler: listSlots });
app.http('getSlot', { methods: ['GET'], route: 'slots/{id}', authLevel: 'anonymous', handler: getSlot });
app.http('myBookings', { methods: ['GET'], route: 'me/bookings', authLevel: 'anonymous', handler: myBookings });
```

`api/src/routes/bookings.ts`:

```ts
import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { requireApproved } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import { bookSlot, withdrawFromSlot } from '../services/slotService.js';
import { ConflictExhausted } from '../infra/cosmos.js';

export async function book(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireApproved(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  try {
    const result = await bookSlot(req.params.id ?? '', who, new Date());
    if ('error' in result) return problem(409, result.error);
    return json(201, result);
  } catch (error) {
    if (error instanceof ConflictExhausted) return problem(409, error.message);
    throw error;
  }
}

export async function withdraw(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireApproved(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  try {
    const result = await withdrawFromSlot(req.params.id ?? '', who, new Date());
    if ('error' in result) return problem(409, result.error);
    return json(200, result);
  } catch (error) {
    if (error instanceof ConflictExhausted) return problem(409, error.message);
    throw error;
  }
}

app.http('bookSlot', { methods: ['POST'], route: 'slots/{id}/book', authLevel: 'anonymous', handler: book });
app.http('withdrawBooking', { methods: ['DELETE'], route: 'slots/{id}/booking', authLevel: 'anonymous', handler: withdraw });
```

Add to `api/src/index.ts`:

```ts
import './routes/slots.js';
import './routes/bookings.js';
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd api && npx vitest run tests/routes/slots.test.ts && npx tsc --noEmit`
Expected: PASS — 5 tests, clean type check.

- [ ] **Step 5: Commit**

```bash
git add api/src/routes/slots.ts api/src/routes/bookings.ts api/src/index.ts \
        api/tests/routes/slots.test.ts
git commit -m "feat: add player slot listing, detail, booking and withdrawal routes"
```

---

## Task 13: Admin player approval, categories and venues

Spec section 8, admin table. Approval is the moment a rank exists, so it is
validated rather than assumed.

**Files:**
- Create: `api/src/routes/admin-players.ts`, `api/src/routes/admin-taxonomy.ts`
- Modify: `api/src/index.ts`
- Test: `api/tests/routes/admin-players.test.ts`

**Interfaces:**
- Consumes: `requireAdmin` (Task 9), `containers` (Task 7), `queueEmail` (Task 8).
- Produces:
  `approvePlayer(target: PlayerDoc, adminId: string, rank: number, categoryId: string): PlayerDoc | { error: string }` — pure, so it is testable without Cosmos;
  `rejectPlayer(target: PlayerDoc): PlayerDoc`;
  `deactivatePlayer(target: PlayerDoc): PlayerDoc`.

- [ ] **Step 1: Write the failing tests**

`api/tests/routes/admin-players.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { approvePlayer, rejectPlayer, deactivatePlayer } from '../../src/routes/admin-players.js';
import type { PlayerDoc } from '../../src/domain/types.js';

const PENDING: PlayerDoc = {
  id: 'p_1', email: 'a@example.com', name: 'Asha', rank: null, categoryId: null,
  status: 'PENDING', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z',
};

describe('approvePlayer', () => {
  it('sets status, rank, category and who approved them', () => {
    const result = approvePlayer(PENDING, 'admin-1', 7, 'cat_int') as PlayerDoc;
    expect(result).toMatchObject({
      status: 'APPROVED', rank: 7, categoryId: 'cat_int', approvedBy: 'admin-1',
    });
    expect(result.approvedAt).toBeTruthy();
  });

  it('refuses approval without a rank, because allocation depends on it', () => {
    expect(approvePlayer(PENDING, 'admin-1', Number.NaN, 'cat_int'))
      .toEqual({ error: 'rank must be a whole number of 1 or more' });
  });

  it('refuses a rank below 1', () => {
    expect(approvePlayer(PENDING, 'admin-1', 0, 'cat_int'))
      .toEqual({ error: 'rank must be a whole number of 1 or more' });
  });

  it('refuses a non-integer rank', () => {
    expect(approvePlayer(PENDING, 'admin-1', 2.5, 'cat_int'))
      .toEqual({ error: 'rank must be a whole number of 1 or more' });
  });

  it('refuses approval without a category', () => {
    expect(approvePlayer(PENDING, 'admin-1', 7, ''))
      .toEqual({ error: 'a category is required' });
  });

  it('accepts a duplicate rank, since ties are legal and broken by booking time', () => {
    expect(approvePlayer(PENDING, 'admin-1', 7, 'cat_int')).toMatchObject({ rank: 7 });
  });

  it('does not mutate the player it was given', () => {
    approvePlayer(PENDING, 'admin-1', 7, 'cat_int');
    expect(PENDING.status).toBe('PENDING');
    expect(PENDING.rank).toBeNull();
  });
});

describe('rejectPlayer / deactivatePlayer', () => {
  it('rejects without touching the rank', () => {
    expect(rejectPlayer(PENDING)).toMatchObject({ status: 'REJECTED' });
  });

  it('deactivates an approved player but keeps their rank for history', () => {
    const approved = { ...PENDING, status: 'APPROVED' as const, rank: 7 };
    expect(deactivatePlayer(approved)).toMatchObject({ status: 'DEACTIVATED', rank: 7 });
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd api && npx vitest run tests/routes/admin-players.test.ts`
Expected: FAIL — `Cannot find module '../../src/routes/admin-players.js'`.

- [ ] **Step 3: Write the admin player routes**

`api/src/routes/admin-players.ts`:

```ts
import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { containers } from '../infra/cosmos.js';
import { requireAdmin } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import { queueEmail } from '../infra/email.js';
import type { CategoryDoc, PlayerDoc } from '../domain/types.js';

export function approvePlayer(
  target: PlayerDoc,
  adminId: string,
  rank: number,
  categoryId: string,
): PlayerDoc | { error: string } {
  if (!Number.isInteger(rank) || rank < 1) {
    return { error: 'rank must be a whole number of 1 or more' };
  }
  if (!categoryId) return { error: 'a category is required' };

  return {
    ...target,
    status: 'APPROVED',
    rank,
    categoryId,
    approvedAt: new Date().toISOString(),
    approvedBy: adminId,
  };
}

export function rejectPlayer(target: PlayerDoc): PlayerDoc {
  return { ...target, status: 'REJECTED' };
}

export function deactivatePlayer(target: PlayerDoc): PlayerDoc {
  return { ...target, status: 'DEACTIVATED' };
}

export async function listPlayers(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const status = new URL(req.url).searchParams.get('status');
  const query = status
    ? { query: 'SELECT * FROM c WHERE c.status = @s ORDER BY c.createdAt ASC', parameters: [{ name: '@s', value: status }] }
    : { query: 'SELECT * FROM c ORDER BY c.rank ASC' };

  const { resources } = await containers.players.items.query<PlayerDoc>(query).fetchAll();
  return json(200, { players: resources });
}

export async function updatePlayer(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const id = req.params.id ?? '';
  const { resource: target } = await containers.players.item(id, id).read<PlayerDoc>();
  if (!target) return problem(404, 'player not found');

  const body = (await req.json().catch(() => null)) as {
    action?: 'approve' | 'reject' | 'deactivate' | 'edit';
    rank?: number; categoryId?: string; isAdmin?: boolean;
  } | null;
  if (!body?.action) return problem(400, 'action is required');

  let updated: PlayerDoc;
  switch (body.action) {
    case 'approve': {
      const result = approvePlayer(target, who.id, Number(body.rank), String(body.categoryId ?? ''));
      if ('error' in result) return problem(400, result.error);
      updated = result;
      break;
    }
    case 'reject':
      updated = rejectPlayer(target);
      break;
    case 'deactivate':
      updated = deactivatePlayer(target);
      break;
    case 'edit': {
      if (body.rank !== undefined && (!Number.isInteger(body.rank) || body.rank < 1)) {
        return problem(400, 'rank must be a whole number of 1 or more');
      }
      updated = {
        ...target,
        ...(body.rank !== undefined ? { rank: body.rank } : {}),
        ...(body.categoryId !== undefined ? { categoryId: body.categoryId } : {}),
        ...(body.isAdmin !== undefined ? { isAdmin: body.isAdmin } : {}),
      };
      break;
    }
  }

  await containers.players.item(id, id).replace(updated);

  if (body.action === 'approve') {
    const { resource: category } = await containers.categories
      .item(updated.categoryId!, updated.categoryId!).read<CategoryDoc>();
    await queueEmail(updated.email, 'REGISTRATION_APPROVED', {
      rank: updated.rank, category: category?.name ?? 'unassigned',
    });
  }
  if (body.action === 'reject') {
    await queueEmail(updated.email, 'REGISTRATION_REJECTED', {});
  }

  return json(200, { player: updated });
}

app.http('listPlayers', { methods: ['GET'], route: 'admin/players', authLevel: 'anonymous', handler: listPlayers });
app.http('updatePlayer', { methods: ['POST'], route: 'admin/players/{id}', authLevel: 'anonymous', handler: updatePlayer });
```

- [ ] **Step 4: Write the categories and venues routes**

`api/src/routes/admin-taxonomy.ts`:

```ts
import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { containers } from '../infra/cosmos.js';
import { requireAdmin } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import type { CategoryDoc, PlayerDoc, SlotDoc, VenueDoc } from '../domain/types.js';

export async function listCategories(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;
  const { resources } = await containers.categories.items
    .query<CategoryDoc>({ query: 'SELECT * FROM c ORDER BY c.sortOrder ASC' }).fetchAll();
  return json(200, { categories: resources });
}

export async function upsertCategory(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const body = (await req.json().catch(() => null)) as
    { id?: string; name?: string; sortOrder?: number } | null;
  if (!body?.name?.trim()) return problem(400, 'name is required');

  const doc: CategoryDoc = {
    id: body.id ?? `cat_${crypto.randomUUID()}`,
    name: body.name.trim(),
    sortOrder: body.sortOrder ?? 0,
  };
  await containers.categories.items.upsert(doc);
  return json(200, { category: doc });
}

export async function deleteCategory(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const id = req.params.id ?? '';
  const { resources } = await containers.players.items.query<PlayerDoc>({
    query: 'SELECT TOP 1 c.id FROM c WHERE c.categoryId = @id',
    parameters: [{ name: '@id', value: id }],
  }).fetchAll();
  if (resources.length > 0) {
    return problem(409, 'this category is in use — reassign those players first');
  }

  await containers.categories.item(id, id).delete();
  return json(200, { deleted: id });
}

export async function listVenues(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;
  const { resources } = await containers.venues.items
    .query<VenueDoc>({ query: 'SELECT * FROM c ORDER BY c.name ASC' }).fetchAll();
  return json(200, { venues: resources });
}

export async function upsertVenue(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const body = (await req.json().catch(() => null)) as
    { id?: string; name?: string; address?: string; defaultCourtCount?: number } | null;
  if (!body?.name?.trim()) return problem(400, 'name is required');

  const doc: VenueDoc = {
    id: body.id ?? `venue_${crypto.randomUUID()}`,
    name: body.name.trim(),
    ...(body.address ? { address: body.address } : {}),
    defaultCourtCount: body.defaultCourtCount ?? 1,
  };
  await containers.venues.items.upsert(doc);
  return json(200, { venue: doc });
}

export async function deleteVenue(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const id = req.params.id ?? '';
  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: 'SELECT TOP 1 c.id FROM c WHERE c.venueId = @id AND c.endsAt >= @now',
    parameters: [{ name: '@id', value: id }, { name: '@now', value: new Date().toISOString() }],
  }).fetchAll();
  if (resources.length > 0) {
    return problem(409, 'this venue has future slots — cancel them first');
  }

  await containers.venues.item(id, id).delete();
  return json(200, { deleted: id });
}

app.http('listCategories', { methods: ['GET'], route: 'admin/categories', authLevel: 'anonymous', handler: listCategories });
app.http('upsertCategory', { methods: ['POST'], route: 'admin/categories', authLevel: 'anonymous', handler: upsertCategory });
app.http('deleteCategory', { methods: ['DELETE'], route: 'admin/categories/{id}', authLevel: 'anonymous', handler: deleteCategory });
app.http('listVenues', { methods: ['GET'], route: 'admin/venues', authLevel: 'anonymous', handler: listVenues });
app.http('upsertVenue', { methods: ['POST'], route: 'admin/venues', authLevel: 'anonymous', handler: upsertVenue });
app.http('deleteVenue', { methods: ['DELETE'], route: 'admin/venues/{id}', authLevel: 'anonymous', handler: deleteVenue });
```

Add to `api/src/index.ts`:

```ts
import './routes/admin-players.js';
import './routes/admin-taxonomy.js';
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `cd api && npx vitest run tests/routes/admin-players.test.ts && npx tsc --noEmit`
Expected: PASS — 9 tests, clean type check.

- [ ] **Step 6: Commit**

```bash
git add api/src/routes/admin-players.ts api/src/routes/admin-taxonomy.ts api/src/index.ts \
        api/tests/routes/admin-players.test.ts
git commit -m "feat: add admin approval, category and venue management"
```

---

## Task 14: Admin slot management and roster actions

Spec sections 6.1, 6.2 and 8. `move` and `swap` pin the affected players and are
guarded so a pin can never exceed what a court can hold.

**Files:**
- Create: `api/src/routes/admin-slots.ts`, `api/src/routes/admin-roster.ts`
- Modify: `api/src/domain/booking.ts` (add `applyRosterAction`)
- Modify: `api/src/index.ts`
- Test: `api/tests/domain/roster-actions.test.ts`

**Interfaces:**
- Consumes: `reconcile`, `applyRemoval` (Tasks 5–6), `validateSlotConfig`, `capacityOf` (Task 1), `mutateSlot`, `removeFromSlot` (Task 11), `requireAdmin` (Task 9).
- Produces:
  ```ts
  export type RosterAction =
    | { kind: 'move'; playerId: string; court: number }
    | { kind: 'swap'; playerA: string; playerB: string }
    | { kind: 'promote'; playerId: string; court?: number }
    | { kind: 'demote'; playerId: string }
    | { kind: 'clearPins' }
    | { kind: 'reallocate' };
  export function applyRosterAction(slot: SlotDoc, action: RosterAction): { slot: SlotDoc } | { error: string }
  ```

- [ ] **Step 1: Write the failing tests**

`api/tests/domain/roster-actions.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { applyRosterAction } from '../../src/domain/booking.js';
import type { BookingEntry, SlotDoc } from '../../src/domain/types.js';

function booking(playerId: string, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId, bookedAt: '2026-09-01T10:00:00.000Z', status: 'CONFIRMED',
    court: null, pinned: false, withdrawnAt: null, removedBy: null, ...over,
  };
}

function slot(bookings: BookingEntry[], over: Partial<SlotDoc> = {}): SlotDoc {
  return {
    id: 's1', venueId: 'v', venueName: 'V',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
    status: 'ALLOCATED', allocatedAt: '2026-09-05T00:00:00.000Z', courtsReleased: 0,
    bookings, ...over,
  };
}

const TEN = slot(Array.from({ length: 10 }, (_, i) =>
  booking(`p${i}`, { court: i < 5 ? 1 : 2 })));

describe('applyRosterAction — move', () => {
  it('moves a player and pins them there', () => {
    // 9 confirmed, so court 2 has a spare seat.
    const nine = slot(TEN.bookings.slice(0, 9));
    const result = applyRosterAction(nine, { kind: 'move', playerId: 'p0', court: 2 });
    expect('slot' in result).toBe(true);
    if ('slot' in result) {
      const moved = result.slot.bookings.find((b) => b.playerId === 'p0')!;
      expect(moved.court).toBe(2);
      expect(moved.pinned).toBe(true);
    }
  });

  it('refuses a move onto a court that is already at the maximum', () => {
    // 10 confirmed across 2 courts means maxAllowed is 5, and court 2 holds 5.
    // Moving p0 there would make it 6.
    expect(applyRosterAction(TEN, { kind: 'move', playerId: 'p0', court: 2 }))
      .toEqual({ error: 'that court would hold more players than the maximum allows' });
  });

  it('allows a move onto a court with room', () => {
    // Only 9 confirmed, so court 2 holds 4 and has a seat spare.
    const nine = slot(TEN.bookings.slice(0, 9));
    const result = applyRosterAction(nine, { kind: 'move', playerId: 'p0', court: 2 });
    expect('slot' in result).toBe(true);
  });

  it('refuses a court number the slot does not have', () => {
    expect(applyRosterAction(TEN, { kind: 'move', playerId: 'p0', court: 3 }))
      .toEqual({ error: 'this slot has 2 courts' });
  });

  it('refuses to move a player who is not confirmed', () => {
    const withWaiter = slot([...TEN.bookings, booking('w', { status: 'WAITLISTED' })]);
    expect(applyRosterAction(withWaiter, { kind: 'move', playerId: 'w', court: 1 }))
      .toEqual({ error: 'that player is not confirmed on this slot' });
  });
});

describe('applyRosterAction — swap', () => {
  it('exchanges two players courts and pins both', () => {
    const result = applyRosterAction(TEN, { kind: 'swap', playerA: 'p0', playerB: 'p9' });
    if ('slot' in result) {
      const a = result.slot.bookings.find((b) => b.playerId === 'p0')!;
      const b = result.slot.bookings.find((b) => b.playerId === 'p9')!;
      expect(a.court).toBe(2);
      expect(b.court).toBe(1);
      expect(a.pinned && b.pinned).toBe(true);
    }
  });

  it('refuses to swap a player with themselves', () => {
    expect(applyRosterAction(TEN, { kind: 'swap', playerA: 'p0', playerB: 'p0' }))
      .toEqual({ error: 'pick two different players' });
  });
});

describe('applyRosterAction — promote and demote', () => {
  it('promotes a waitlisted player to confirmed', () => {
    const s = slot([...TEN.bookings.slice(0, 9), booking('w', { status: 'WAITLISTED' })]);
    const result = applyRosterAction(s, { kind: 'promote', playerId: 'w' });
    if ('slot' in result) {
      expect(result.slot.bookings.find((b) => b.playerId === 'w')!.status).toBe('CONFIRMED');
    }
  });

  it('pins a promotion that names a court', () => {
    const s = slot([...TEN.bookings.slice(0, 9), booking('w', { status: 'WAITLISTED' })]);
    const result = applyRosterAction(s, { kind: 'promote', playerId: 'w', court: 2 });
    if ('slot' in result) {
      const w = result.slot.bookings.find((b) => b.playerId === 'w')!;
      expect(w.court).toBe(2);
      expect(w.pinned).toBe(true);
    }
  });

  it('demotes a confirmed player but keeps their original booking time', () => {
    const result = applyRosterAction(TEN, { kind: 'demote', playerId: 'p0' });
    if ('slot' in result) {
      const p0 = result.slot.bookings.find((b) => b.playerId === 'p0')!;
      expect(p0.status).toBe('WAITLISTED');
      expect(p0.bookedAt).toBe('2026-09-01T10:00:00.000Z');
      expect(p0.court).toBeNull();
      expect(p0.pinned).toBe(false);
    }
  });
});

describe('applyRosterAction — clearPins', () => {
  it('unpins everyone without changing their courts', () => {
    const pinned = slot(TEN.bookings.map((b) => ({ ...b, pinned: true })));
    const result = applyRosterAction(pinned, { kind: 'clearPins' });
    if ('slot' in result) {
      expect(result.slot.bookings.every((b) => !b.pinned)).toBe(true);
      expect(result.slot.bookings.map((b) => b.court)).toEqual(TEN.bookings.map((b) => b.court));
    }
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd api && npx vitest run tests/domain/roster-actions.test.ts`
Expected: FAIL — `applyRosterAction` is not exported from `booking.js`.

- [ ] **Step 3: Add `applyRosterAction` to `api/src/domain/booking.ts`**

Append to the file, and add `import { MAX_PINS_ERROR } from './allocation.js';` to its imports:

```ts
export type RosterAction =
  | { kind: 'move'; playerId: string; court: number }
  | { kind: 'swap'; playerA: string; playerB: string }
  | { kind: 'promote'; playerId: string; court?: number }
  | { kind: 'demote'; playerId: string }
  | { kind: 'clearPins' }
  | { kind: 'reallocate' };

/**
 * `remove` is handled by the route rather than here, because it needs the target's
 * email address to notify them. It is part of the wire format, not of this union,
 * so the route parses into RequestedAction and dispatches before reaching here.
 */
export type RequestedAction = RosterAction | { kind: 'remove'; playerId: string };

function confirmedEntry(slot: SlotDoc, playerId: string): BookingEntry | undefined {
  return slot.bookings.find((b) => b.playerId === playerId && b.status === 'CONFIRMED');
}

function patch(slot: SlotDoc, playerId: string, changes: Partial<BookingEntry>): SlotDoc {
  return {
    ...slot,
    bookings: slot.bookings.map((b) => (b.playerId === playerId ? { ...b, ...changes } : b)),
  };
}

/** The ceiling a court may reach given how many players are actually confirmed. */
function maxAllowedFor(slot: SlotDoc): number {
  const confirmed = confirmedOf(slot).length;
  const courtsOpen = Math.max(1, Math.min(slot.courtCount, Math.floor(confirmed / slot.minPerCourt)));
  return Math.max(slot.maxPerCourt, Math.ceil(confirmed / courtsOpen));
}

export function applyRosterAction(slot: SlotDoc, action: RosterAction): TransitionResult {
  switch (action.kind) {
    case 'move': {
      if (action.court < 1 || action.court > slot.courtCount) {
        return { error: `this slot has ${slot.courtCount} courts` };
      }
      if (!confirmedEntry(slot, action.playerId)) {
        return { error: 'that player is not confirmed on this slot' };
      }
      const occupants = slot.bookings.filter(
        (b) => b.status === 'CONFIRMED' && b.court === action.court && b.playerId !== action.playerId,
      ).length;
      if (occupants + 1 > maxAllowedFor(slot)) return { error: MAX_PINS_ERROR };

      return { slot: patch(slot, action.playerId, { court: action.court, pinned: true }) };
    }

    case 'swap': {
      if (action.playerA === action.playerB) return { error: 'pick two different players' };
      const a = confirmedEntry(slot, action.playerA);
      const b = confirmedEntry(slot, action.playerB);
      if (!a || !b) return { error: 'that player is not confirmed on this slot' };

      const swapped = patch(
        patch(slot, action.playerA, { court: b.court, pinned: true }),
        action.playerB,
        { court: a.court, pinned: true },
      );
      return { slot: swapped };
    }

    case 'promote': {
      const entry = slot.bookings.find(
        (b) => b.playerId === action.playerId && b.status === 'WAITLISTED',
      );
      if (!entry) return { error: 'that player is not on the waiting list' };
      if (action.court !== undefined && (action.court < 1 || action.court > slot.courtCount)) {
        return { error: `this slot has ${slot.courtCount} courts` };
      }
      return {
        slot: patch(slot, action.playerId, {
          status: 'CONFIRMED',
          ...(action.court !== undefined ? { court: action.court, pinned: true } : {}),
        }),
      };
    }

    case 'demote': {
      if (!confirmedEntry(slot, action.playerId)) {
        return { error: 'that player is not confirmed on this slot' };
      }
      // bookedAt is deliberately untouched: a demoted player keeps their queue place.
      return { slot: patch(slot, action.playerId, { status: 'WAITLISTED', court: null, pinned: false }) };
    }

    case 'clearPins':
      return { slot: { ...slot, bookings: slot.bookings.map((b) => ({ ...b, pinned: false })) } };

    case 'reallocate':
      return { slot };
  }
}
```

- [ ] **Step 4: Write the admin slot and roster routes**

`api/src/routes/admin-slots.ts`:

```ts
import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { containers, readSlot } from '../infra/cosmos.js';
import { requireAdmin } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import { queueEmail } from '../infra/email.js';
import { capacityOf, validateSlotConfig } from '../domain/rules.js';
import { confirmedOf } from '../domain/booking.js';
import { loadPlayers } from '../services/slotService.js';
import { slotDetailFor } from './slots.js';
import type { SlotDoc, VenueDoc } from '../domain/types.js';

const DEFAULT_MAX_PER_COURT = 5;
const DEFAULT_MIN_PER_COURT = 4;

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export async function createSlot(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const body = (await req.json().catch(() => null)) as {
    venueId?: string; startsAt?: string; endsAt?: string;
    courtCount?: number; maxPerCourt?: number; minPerCourt?: number;
  } | null;
  if (!body?.venueId || !body.startsAt || !body.endsAt) {
    return problem(400, 'venueId, startsAt and endsAt are required');
  }

  const { resource: venue } = await containers.venues.item(body.venueId, body.venueId).read<VenueDoc>();
  if (!venue) return problem(404, 'venue not found');

  const config = {
    courtCount: body.courtCount ?? venue.defaultCourtCount,
    maxPerCourt: body.maxPerCourt ?? DEFAULT_MAX_PER_COURT,
    minPerCourt: body.minPerCourt ?? DEFAULT_MIN_PER_COURT,
  };
  const errors = validateSlotConfig(config);
  if (errors.length > 0) return problem(400, errors.join('; '));

  const slot: SlotDoc = {
    id: `slot_${body.startsAt.replace(/[:.]/g, '')}_${slugify(venue.name)}`,
    venueId: venue.id,
    venueName: venue.name,
    startsAt: new Date(body.startsAt).toISOString(),
    endsAt: new Date(body.endsAt).toISOString(),
    ...config,
    status: 'OPEN',
    allocatedAt: null,
    courtsReleased: 0,
    bookings: [],
  };

  try {
    await containers.slots.items.create(slot);
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: number }).code === 409) {
      return problem(409, 'a slot already exists at that venue and time');
    }
    throw error;
  }
  return json(201, { slot });
}

export async function editSlot(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const slot = await readSlot(req.params.id ?? '');
  if (!slot) return problem(404, 'slot not found');

  const body = (await req.json().catch(() => null)) as {
    courtCount?: number; maxPerCourt?: number; minPerCourt?: number;
    startsAt?: string; endsAt?: string;
  } | null;
  if (!body) return problem(400, 'nothing to change');

  const config = {
    courtCount: body.courtCount ?? slot.courtCount,
    maxPerCourt: body.maxPerCourt ?? slot.maxPerCourt,
    minPerCourt: body.minPerCourt ?? slot.minPerCourt,
  };
  const errors = validateSlotConfig(config);
  if (errors.length > 0) return problem(400, errors.join('; '));

  const updated: SlotDoc = {
    ...slot,
    ...config,
    ...(body.startsAt ? { startsAt: new Date(body.startsAt).toISOString() } : {}),
    ...(body.endsAt ? { endsAt: new Date(body.endsAt).toISOString() } : {}),
  };
  await containers.slots.item(updated.id, updated.id).replace(updated);

  // An edit never evicts anyone; it can leave the roster above capacity, which
  // simply stops further bookings until withdrawals bring it back down.
  return json(200, {
    slot: updated,
    overCapacity: Math.max(0, confirmedOf(updated).length - capacityOf(updated)),
  });
}

/** Shared by the cancel route and the UNDER_STRENGTH decision endpoint. */
export async function cancelSlotById(
  slotId: string,
  reason: string,
): Promise<{ slot: SlotDoc } | { error: string }> {
  const slot = await readSlot(slotId);
  if (!slot) return { error: 'slot not found' };

  const cancelled: SlotDoc = { ...slot, status: 'CANCELLED' };
  await containers.slots.item(slot.id, slot.id).replace(cancelled);

  const players = await loadPlayers(slot.bookings.map((b) => b.playerId));
  for (const booking of slot.bookings) {
    if (booking.status !== 'CONFIRMED' && booking.status !== 'WAITLISTED') continue;
    const player = players.get(booking.playerId);
    if (player) {
      await queueEmail(player.email, 'SLOT_CANCELLED', {
        venueName: slot.venueName, startsAt: slot.startsAt, reason,
      });
    }
  }

  return { slot: cancelled };
}

export async function cancelSlot(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const result = await cancelSlotById(req.params.id ?? '', 'Cancelled by the club admin.');
  return 'error' in result ? problem(404, result.error) : json(200, result);
}

export async function getRoster(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const slot = await readSlot(req.params.id ?? '');
  if (!slot) return problem(404, 'slot not found');

  const players = await loadPlayers(slot.bookings.map((b) => b.playerId));
  return json(200, slotDetailFor(slot, who, players));
}

app.http('createSlot', { methods: ['POST'], route: 'admin/slots', authLevel: 'anonymous', handler: createSlot });
app.http('editSlot', { methods: ['PATCH'], route: 'admin/slots/{id}', authLevel: 'anonymous', handler: editSlot });
app.http('cancelSlot', { methods: ['DELETE'], route: 'admin/slots/{id}', authLevel: 'anonymous', handler: cancelSlot });
app.http('getRoster', { methods: ['GET'], route: 'admin/slots/{id}/roster', authLevel: 'anonymous', handler: getRoster });
```

`api/src/routes/admin-roster.ts`:

```ts
import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { requireAdmin } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import { ConflictExhausted, containers } from '../infra/cosmos.js';
import { applyRosterAction, type RequestedAction } from '../domain/booking.js';
import { mutateSlot, removeFromSlot } from '../services/slotService.js';
import { cancelSlotById } from './admin-slots.js';
import type { PlayerDoc } from '../domain/types.js';

const KINDS = ['move', 'swap', 'promote', 'demote', 'clearPins', 'reallocate', 'remove'] as const;

export async function rosterAction(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const slotId = req.params.id ?? '';
  const body = (await req.json().catch(() => null)) as { kind?: string } | null;
  if (!body?.kind || !KINDS.includes(body.kind as (typeof KINDS)[number])) {
    return problem(400, `kind must be one of: ${KINDS.join(', ')}`);
  }
  const action = body as RequestedAction;

  try {
    if (action.kind === 'remove') {
      const { playerId } = action;
      const { resource: target } = await containers.players.item(playerId, playerId).read<PlayerDoc>();
      if (!target) return problem(404, 'player not found');
      const result = await removeFromSlot(slotId, target, who.id, new Date());
      return 'error' in result ? problem(409, result.error) : json(200, result);
    }

    const result = await mutateSlot(
      slotId,
      (slot) => applyRosterAction(slot, action),
      { forceAllocate: action.kind === 'reallocate' },
    );
    return 'error' in result ? problem(409, result.error) : json(200, { slot: result.slot });
  } catch (error) {
    if (error instanceof ConflictExhausted) return problem(409, error.message);
    throw error;
  }
}

export async function decideSlot(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const body = (await req.json().catch(() => null)) as { decision?: 'playAnyway' | 'cancel' } | null;
  if (body?.decision !== 'playAnyway' && body?.decision !== 'cancel') {
    return problem(400, 'decision must be playAnyway or cancel');
  }

  if (body.decision === 'cancel') {
    const cancelled = await cancelSlotById(
      req.params.id ?? '',
      'Too few players signed up for this session.',
    );
    return 'error' in cancelled ? problem(404, cancelled.error) : json(200, cancelled);
  }

  const result = await mutateSlot(
    req.params.id ?? '',
    (slot) => ({ slot }),
    { ignoreMinimum: true, forceAllocate: true },
  );
  return 'error' in result ? problem(409, result.error) : json(200, { slot: result.slot });
}

app.http('rosterAction', { methods: ['POST'], route: 'admin/slots/{id}/roster/actions', authLevel: 'anonymous', handler: rosterAction });
app.http('decideSlot', { methods: ['POST'], route: 'admin/slots/{id}/decide', authLevel: 'anonymous', handler: decideSlot });
```

Add to `api/src/index.ts`:

```ts
import './routes/admin-slots.js';
import './routes/admin-roster.js';
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `cd api && npx vitest run tests/domain/roster-actions.test.ts && npx tsc --noEmit`
Expected: PASS — 11 tests, clean type check.

- [ ] **Step 6: Run the full suite**

Run: `cd api && npm test`
Expected: PASS — every unit test from Tasks 1 through 14.

- [ ] **Step 7: Commit**

```bash
git add api/src/domain/booking.ts api/src/routes/admin-slots.ts api/src/routes/admin-roster.ts \
        api/src/index.ts api/tests/domain/roster-actions.test.ts
git commit -m "feat: add admin slot management and pinning roster actions"
```

---

## Task 15: The scheduled tick

Spec section 10. Three jobs, all idempotent, so a duplicated or missed run is
harmless.

**Files:**
- Create: `api/src/services/tickService.ts`, `api/src/routes/cron.ts`
- Modify: `api/src/index.ts`
- Test: `api/tests/services/tick.test.ts`

**Interfaces:**
- Consumes: `containers` (Task 7), `mutateSlot` (Task 11), `dispatchOutbox` (Task 8), `requireCronSecret` (Task 9), `queueEmail` (Task 8), `adminEmails` (Task 10).
- Produces:
  `dueForCutoff(now: Date): Promise<SlotDoc[]>`,
  `finishedSlots(now: Date): Promise<SlotDoc[]>`,
  `terminalStatusFor(slot: SlotDoc): 'COMPLETED' | 'CANCELLED'`,
  `runTick(now?: Date): Promise<{ finalised: number; completed: number; cancelled: number; sent: number; failed: number }>`.

- [ ] **Step 1: Write the failing test**

`api/tests/services/tick.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { terminalStatusFor } from '../../src/services/tickService.js';
import type { SlotDoc } from '../../src/domain/types.js';

function slot(status: SlotDoc['status']): SlotDoc {
  return {
    id: 's1', venueId: 'v', venueName: 'V',
    startsAt: '2026-09-08T18:00:00.000Z', endsAt: '2026-09-08T20:00:00.000Z',
    courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
    status, allocatedAt: null, courtsReleased: 0, bookings: [],
  };
}

describe('terminalStatusFor', () => {
  it('completes a slot that was allocated and has now finished', () => {
    expect(terminalStatusFor(slot('ALLOCATED'))).toBe('COMPLETED');
  });

  it('cancels an UNDER_STRENGTH slot the admin never decided on', () => {
    // Spec section 6.2: no slot may sit non-terminal forever.
    expect(terminalStatusFor(slot('UNDER_STRENGTH'))).toBe('CANCELLED');
  });

  it('completes an OPEN slot that somehow reached its end time', () => {
    expect(terminalStatusFor(slot('OPEN'))).toBe('COMPLETED');
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd api && npx vitest run tests/services/tick.test.ts`
Expected: FAIL — `Cannot find module '../../src/services/tickService.js'`.

- [ ] **Step 3: Write the tick service**

`api/src/services/tickService.ts`:

```ts
import { containers } from '../infra/cosmos.js';
import { dispatchOutbox, queueEmail } from '../infra/email.js';
import { cutoffAt } from '../domain/rules.js';
import { mutateSlot, loadPlayers } from './slotService.js';
import { adminEmails } from './playerService.js';
import type { SlotDoc } from '../domain/types.js';

/** OPEN slots whose cutoff has passed but which have not been allocated yet. */
export async function dueForCutoff(now: Date): Promise<SlotDoc[]> {
  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: 'SELECT * FROM c WHERE c.status = "OPEN" AND c.endsAt >= @now',
    parameters: [{ name: '@now', value: now.toISOString() }],
  }).fetchAll();

  return resources.filter((slot) => now.getTime() >= new Date(cutoffAt(slot)).getTime());
}

export async function finishedSlots(now: Date): Promise<SlotDoc[]> {
  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: 'SELECT * FROM c WHERE c.endsAt < @now AND c.status NOT IN ("COMPLETED", "CANCELLED")',
    parameters: [{ name: '@now', value: now.toISOString() }],
  }).fetchAll();
  return resources;
}

/**
 * An UNDER_STRENGTH slot the admin never answered is cancelled, not completed —
 * the session did not happen and the record should say so.
 */
export function terminalStatusFor(slot: SlotDoc): 'COMPLETED' | 'CANCELLED' {
  return slot.status === 'UNDER_STRENGTH' ? 'CANCELLED' : 'COMPLETED';
}

export async function runTick(now: Date = new Date()): Promise<{
  finalised: number; completed: number; cancelled: number; sent: number; failed: number;
}> {
  let finalised = 0;
  let completed = 0;
  let cancelled = 0;

  // 1. Finalise everything past its cutoff. mutateSlot's reconcile allocates,
  //    releases courts, and queues the resulting emails.
  for (const slot of await dueForCutoff(now)) {
    const result = await mutateSlot(slot.id, (s) => ({ slot: s }), {}, now);
    if (!('error' in result)) finalised++;
  }

  // 2. Close out finished slots.
  const admins = await adminEmails();
  for (const slot of await finishedSlots(now)) {
    const status = terminalStatusFor(slot);
    await containers.slots.item(slot.id, slot.id).replace({ ...slot, status });

    if (status === 'CANCELLED') {
      cancelled++;
      const players = await loadPlayers(slot.bookings.map((b) => b.playerId));
      const reason = 'Too few players signed up and the club admin did not respond in time.';
      for (const booking of slot.bookings) {
        if (booking.status !== 'CONFIRMED' && booking.status !== 'WAITLISTED') continue;
        const player = players.get(booking.playerId);
        if (player) {
          await queueEmail(player.email, 'SLOT_CANCELLED', {
            venueName: slot.venueName, startsAt: slot.startsAt, reason,
          });
        }
      }
      for (const admin of admins) {
        await queueEmail(admin, 'SLOT_CANCELLED', {
          venueName: slot.venueName, startsAt: slot.startsAt, reason,
        });
      }
    } else {
      completed++;
    }
  }

  // 3. Deliver whatever is waiting, including anything queued above.
  const { sent, failed } = await dispatchOutbox();

  return { finalised, completed, cancelled, sent, failed };
}
```

`api/src/routes/cron.ts`:

```ts
import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { requireCronSecret } from '../infra/auth.js';
import { json } from '../infra/http.js';
import { runTick } from '../services/tickService.js';

export async function tick(req: HttpRequest): Promise<HttpResponseInit> {
  const denied = requireCronSecret(req);
  if (denied) return denied;
  return json(200, await runTick());
}

app.http('cronTick', { methods: ['POST'], route: 'cron/tick', authLevel: 'anonymous', handler: tick });
```

Add to `api/src/index.ts`:

```ts
import './routes/cron.js';
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd api && npx vitest run tests/services/tick.test.ts && npx tsc --noEmit`
Expected: PASS — 3 tests, clean type check.

- [ ] **Step 5: Commit**

```bash
git add api/src/services/tickService.ts api/src/routes/cron.ts api/src/index.ts \
        api/tests/services/tick.test.ts
git commit -m "feat: add idempotent scheduled tick for cutoffs, closures and email delivery"
```

---

## Task 16: Deployment to Azure Static Web Apps

Spec section 13. Free tier throughout; the hourly poke comes from GitHub Actions
because SWA managed functions cannot be timer-triggered.

**Files:**
- Create: `staticwebapp.config.json`, `.github/workflows/deploy.yml`, `.github/workflows/cutoff.yml`
- Create: `README.md`
- Test: manual verification against the deployed instance

**Interfaces:**
- Consumes: the whole API.
- Produces: a deployed site; no code interfaces.

- [ ] **Step 1: Write the SWA routing config**

`staticwebapp.config.json`:

```json
{
  "navigationFallback": {
    "rewrite": "/index.html",
    "exclude": ["/api/*", "/assets/*", "*.{css,js,png,svg,ico,webmanifest}"]
  },
  "responseOverrides": {
    "401": { "statusCode": 401 },
    "404": { "rewrite": "/index.html" }
  },
  "globalHeaders": {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY"
  },
  "platform": { "apiRuntime": "node:20" }
}
```

- [ ] **Step 2: Write the deploy workflow**

`.github/workflows/deploy.yml`:

```yaml
name: Deploy

on:
  push:
    branches: [main]
  pull_request:
    types: [opened, synchronize, reopened, closed]
    branches: [main]

jobs:
  test:
    if: github.event.action != 'closed'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '20'
      - run: npm ci
        working-directory: api
      - run: npx tsc --noEmit
        working-directory: api
      - run: npm test
        working-directory: api

  deploy:
    needs: test
    if: github.event.action != 'closed'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: Azure/static-web-apps-deploy@v1
        with:
          azure_static_web_apps_api_token: ${{ secrets.AZURE_STATIC_WEB_APPS_API_TOKEN }}
          repo_token: ${{ secrets.GITHUB_TOKEN }}
          action: upload
          app_location: 'web'
          api_location: 'api'
          output_location: 'dist'

  close_preview:
    if: github.event.action == 'closed'
    runs-on: ubuntu-latest
    steps:
      - uses: Azure/static-web-apps-deploy@v1
        with:
          azure_static_web_apps_api_token: ${{ secrets.AZURE_STATIC_WEB_APPS_API_TOKEN }}
          action: close
```

Note: `app_location: 'web'` refers to the SPA delivered by plan 2. Until that
exists, create `web/index.html` with a single line — `<h1>Court booking API</h1>` —
and `web/package.json` with `{"scripts":{"build":"mkdir -p dist && cp index.html dist/"}}`
so the deploy has something to upload.

- [ ] **Step 3: Write the hourly cutoff workflow**

`.github/workflows/cutoff.yml`:

```yaml
name: Cutoff tick

on:
  schedule:
    - cron: '0 * * * *'
  workflow_dispatch:

jobs:
  tick:
    runs-on: ubuntu-latest
    steps:
      - name: Poke the cutoff endpoint
        run: |
          response=$(curl --silent --show-error --fail-with-body \
            --max-time 120 \
            -X POST "${{ secrets.PUBLIC_BASE_URL }}/api/cron/tick" \
            -H "x-cron-secret: ${{ secrets.CRON_SECRET }}")
          echo "$response"
```

- [ ] **Step 4: Write the README with the setup that cannot be automated**

`README.md`:

```markdown
# Badminton Court Booking

Design: `docs/superpowers/specs/2026-09-04-badminton-booking-design.md`

## One-time Azure setup

1. **Cosmos DB** — create an account with the **free tier enabled** (one per
   subscription, 1000 RU/s and 25 GB, perpetual). Then run:

   ```bash
   COSMOS_ENDPOINT=... COSMOS_KEY=... node --experimental-strip-types scripts/provision.ts
   ```

2. **Static Web App** — create one on the **Free** plan, linked to this repo.
   Azure adds `AZURE_STATIC_WEB_APPS_API_TOKEN` to the repo secrets itself.

3. **Brevo** — create a free account (300 emails/day) and add SPF and DKIM
   records for your domain. Deliverability is not optional here: a magic link in
   a spam folder means the player cannot sign in at all.

## App settings (SWA → Configuration)

| Name | Notes |
|---|---|
| `COSMOS_ENDPOINT` | `https://<account>.documents.azure.com:443/` |
| `COSMOS_KEY` | Primary key |
| `BREVO_API_KEY` | Brevo transactional API key |
| `BREVO_SENDER` | A verified sender on your domain |
| `JWT_SECRET` | 32+ random characters |
| `CRON_SECRET` | 32+ random characters, also a GitHub repo secret |
| `ADMIN_EMAILS` | Comma-separated bootstrap admins, auto-approved on registration |
| `PUBLIC_BASE_URL` | e.g. `https://club.azurestaticapps.net`, no trailing slash |

Also add `CRON_SECRET` and `PUBLIC_BASE_URL` as **GitHub repo secrets** so the
hourly workflow can authenticate.

## Local development

```bash
cd api && npm install && npm test          # unit tests, no emulator needed
COSMOS_EMULATOR=1 npx vitest run tests/integration   # requires the Cosmos emulator
```
```

- [ ] **Step 5: Verify the deployment end to end**

After the first successful deploy, confirm each of these by hand:

1. `POST /api/register` with an `ADMIN_EMAILS` address returns 201 and the player is `APPROVED` with `isAdmin: true`.
2. `POST /api/auth/request-link` returns `{"sent":true}` for that address **and** for `nobody@nowhere.invalid` — the responses must be byte-identical.
3. The magic-link email arrives; clicking it lands on `/` with a `session` cookie set.
4. `POST /api/cron/tick` without the header returns 401; with the header it returns the counts object.
5. Trigger `.github/workflows/cutoff.yml` via **workflow_dispatch** and confirm it prints the same counts.

- [ ] **Step 6: Commit**

```bash
git add staticwebapp.config.json .github/workflows/deploy.yml .github/workflows/cutoff.yml README.md
git commit -m "feat: deploy to Azure Static Web Apps with an hourly cutoff workflow"
```

---

## Spec coverage

Every numbered spec section, and where it is built:

| Spec section | Task(s) |
|---|---|
| 2 — Decisions D1, D8, D9 (capacity, release, overflow) | 1, 2, 6 |
| 2 — D2, D3 (rank drives allocation, booking order confirms) | 2, 5 |
| 2 — D4, D5 (best-fit promotion, position is informational) | 4, 8, 12 |
| 2 — D6, D7 (fill-time allocation, shared cutoff) | 6, 15 |
| 2 — D10 (under strength, admin decides) | 6, 14, 15 |
| 2 — D11 (pins) | 3, 14 |
| 2 — D12 (magic link) | 10 |
| 2 — D13, D14, D15 (Azure, GitHub cron, Brevo) | 7, 8, 16 |
| 3 — Architecture | 16 |
| 4.1–4.7 — Containers | 1, 7 |
| 5.1–5.3 — Allocation DP | 2 |
| 5.4 — Pins and the fallback | 3 |
| 5.5 — Best rank fit | 4 |
| 6.1 — Booking rules, waitlist position, demote | 5, 14 |
| 6.2 — Status transitions | 6, 15 |
| 6.3 — Concurrency | 7 |
| 7 — Authentication | 9, 10 |
| 8 — API surface | 10, 12, 13, 14, 15 |
| 9 — Email | 8, 11 |
| 10 — Scheduled job | 15, 16 |
| 11 — Failure handling | 7, 8, 12 |
| 12 — Testing | every task |
| 13 — Structure and deployment | 1, 16 |
| 15 — Standing assumptions | 8 (Europe/London rendering), 12 (own-court visibility) |

