# Badminton Booking — Local Demo Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the whole booking system on a laptop — real Cosmos semantics, real emails visible in the terminal, and a small web UI to click through — with no Azure account and nothing deployed.

**Architecture:** The API is finished and merged; this plan does not change its behaviour. It adds three things around it: a Docker-hosted Cosmos emulator with a seed script, a console email transport so magic links land in the terminal instead of Brevo, and a no-framework static UI in `web/` served by the Static Web Apps CLI, which proxies `/api/*` to the Functions host exactly as Azure does in production.

**Tech Stack:** Node 20, TypeScript 5.x strict, Azure Functions v4, `@azure/cosmos` 4, Vitest, Docker (`mcr.microsoft.com/cosmosdb/linux/azure-cosmos-emulator:vnext-preview`), Azure Functions Core Tools v4, Azure Static Web Apps CLI. The UI is plain HTML + ES modules — no framework, no bundler, no build step beyond copying files.

**Spec:** `docs/superpowers/specs/2026-09-04-badminton-booking-design.md` — sections 7 (auth), 8 (API surface), 9 (email) and 15 (standing assumptions) bind this plan. The API contract in section 8 is authoritative; this plan consumes it and must not change it.

## Verified facts (established by a spike — do not re-litigate)

These were checked against a running emulator before this plan was written:

- `PROTOCOL=http` on the `vnext-preview` image serves plain HTTP on 8081. **No TLS certificate work is needed.** Ready in ~20 seconds.
- The emulator **enforces `If-Match`**: a second write with a stale etag is rejected with code `412`. Optimistic concurrency behaves as the design assumes.
- `api/scripts/provision.ts` creates all seven containers against it **unchanged**.
- The well-known emulator key is `C2y6yDjf5/R+ob0N8A7Cgv30VRDJIWEHLM+4QDU5DE2nQ9nDuVTqobD4b8mGGyPMbIZnqyMsEcaGQy67XIw/Jw==`. It is public, fixed, and safe to commit.

## Global Constraints

- TypeScript 5.x strict, including `noUncheckedIndexedAccess`. Node 20, ES2022, ESM — **every relative import ends in `.js`**.
- `api/src/domain/**` stays pure: no imports of `@azure/cosmos`, `node:*`, `jose`, or anything under `api/src/infra/**` or `api/src/services/**`. A recursive purity test enforces this.
- Every Cosmos write that could race goes through `withEtagRetry` with `If-Match`. A bare `.replace()` on a document another request can touch is a defect.
- Emails queue through the outbox: state commits first, `queueEmail` after. Email failure never fails or rolls back a state change.
- Vitest. `vi.mock` factories must not capture outer bindings — use `vi.hoisted()`.
- **No behaviour change to the API.** This plan adds local-only affordances gated behind environment variables. If a task seems to require changing what a route returns, stop and report it rather than changing it.
- The existing suite is **247 passed, 1 skipped**. Every task must leave it green, and must not weaken or delete an existing test.
- `web/` is plain HTML/CSS/ES modules. No framework, no bundler, no npm dependencies in `web/`.
- All times display in Europe/London; all storage is UTC (spec §15.1).

## File structure

```
docker-compose.yml              Cosmos emulator service (new, repo root)
api/.env.example                Documented local settings (new — in api/, not the root)
api/local.settings.json.example Functions host settings template (new)
api/vitest.integration.config.ts   Emulator-only test config (new)
api/src/infra/email.ts          MODIFIED: console transport branch
api/src/infra/jwt.ts            MODIFIED: Secure flag conditional on LOCAL_DEV
api/scripts/seed.ts             Demo data: categories, venues, players, slots (new)
api/tests/integration/etag.test.ts  MODIFIED: made non-vacuous
web/index.html                  App shell + client-side router
web/app.js                      Router, session bootstrap, page dispatch
web/api.js                      Typed-ish fetch wrapper over /api
web/pages/sign-in.js            Email entry + pending/rejected states
web/pages/slots.js              Slot list, detail, book, withdraw
web/pages/admin.js              Players, taxonomy, slots, roster actions
web/style.css                   One stylesheet, no framework
web/package.json                MODIFIED: build copies the whole tree
README.md                       MODIFIED: "Run the demo locally" section
```

---

## Task 1: Console email transport

Magic links are the only way to log in, and Brevo is not available locally. Without this task the demo cannot get past the sign-in screen.

**Files:**
- Modify: `api/src/infra/email.ts` (the `transmit` function, currently lines 17-38)
- Test: `api/tests/infra/email.test.ts`

**Interfaces:**
- Consumes: nothing from other tasks.
- Produces: `EMAIL_TRANSPORT=console` writes every email to stdout and to `.local/mail/<timestamp>-<template>.txt`, and never calls Brevo. Task 10's walkthrough depends on the file path being exactly `.local/mail/`.

- [ ] **Step 1: Write the failing test**

Add to `api/tests/infra/email.test.ts`. Note `vi.hoisted()` — the mock factory must not capture an outer binding:

```ts
const mocks = vi.hoisted(() => ({
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock('node:fs', () => ({
  writeFileSync: mocks.writeFileSync,
  mkdirSync: mocks.mkdirSync,
}));

describe('console email transport', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    mocks.writeFileSync.mockClear();
    mocks.fetch.mockClear();
    vi.stubGlobal('fetch', mocks.fetch);
  });

  it('writes the email to disk and never calls Brevo', async () => {
    vi.stubEnv('EMAIL_TRANSPORT', 'console');
    vi.stubEnv('BREVO_API_KEY', 'should-not-be-used');
    vi.stubEnv('BREVO_SENDER', 'noreply@example.com');

    await sendNow('player@example.com', 'MAGIC_LINK', { link: 'http://localhost:4280/api/auth/callback?token=abc' });

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.writeFileSync).toHaveBeenCalledOnce();
    const [path, body] = mocks.writeFileSync.mock.calls[0]!;
    expect(String(path)).toContain('.local/mail');
    expect(String(path)).toContain('MAGIC_LINK');
    expect(String(body)).toContain('player@example.com');
    expect(String(body)).toContain('token=abc');
  });

  it('still uses Brevo when the transport is not set', async () => {
    vi.stubEnv('BREVO_API_KEY', 'key');
    vi.stubEnv('BREVO_SENDER', 'noreply@example.com');
    mocks.fetch.mockResolvedValue({ ok: true, status: 201, text: async () => '' });

    await sendNow('player@example.com', 'MAGIC_LINK', { link: 'http://x/y' });

    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.writeFileSync).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run the test and watch it fail**

Run: `cd api && npx vitest run tests/infra/email.test.ts`
Expected: FAIL — the console case calls `fetch` (or throws on the missing key), and `writeFileSync` is never called.

- [ ] **Step 3: Add the transport branch**

In `api/src/infra/email.ts`, add the import and a branch at the very top of `transmit`, before the Brevo key lookup:

```ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { render } from '../emails/templates.js';

const MAIL_DIR = '.local/mail';

/**
 * Local-only transport. Gated on EMAIL_TRANSPORT so the production path is
 * byte-identical when it is unset: a demo that silently swallowed real mail
 * would be worse than one that cannot send it at all.
 */
function writeToConsole(to: string, template: TemplateId, payload: Record<string, unknown>): void {
  // templates.ts exports `render`, returning { subject, text } — not `body`.
  const { subject, text } = render(template, payload);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = `To: ${to}\nTemplate: ${template}\nSubject: ${subject}\n\n${text}\n`;

  mkdirSync(MAIL_DIR, { recursive: true });
  writeFileSync(`${MAIL_DIR}/${stamp}-${template}.txt`, file, 'utf8');
  console.log(`\n=== EMAIL -> ${to} [${template}] ===\n${subject}\n\n${text}\n=== end ===\n`);
}
```

Then in `transmit`, as the first statement:

```ts
if (process.env.EMAIL_TRANSPORT === 'console') {
  writeToConsole(to, template, payload);
  return;
}
```

`transmit`'s `payload` parameter is typed `Record<string, unknown>` while `render` takes `Payload`. If `tsc` objects, widen at the call site the way the existing Brevo branch does — do not loosen `render`'s signature.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `cd api && npx vitest run && npx tsc --noEmit`
Expected: PASS, 249 passed / 1 skipped, tsc clean.

- [ ] **Step 5: Commit**

```
git add api/src/infra/email.ts api/tests/infra/email.test.ts
git commit -m "feat: console email transport for local runs"
```

---

## Task 2: Make the session cookie work over local HTTP

`sessionCookie` sets `Secure`. Chrome, Edge and Firefox treat `http://localhost` as trustworthy and accept it; Safari historically does not. The demo should not depend on which browser is open.

**Files:**
- Modify: `api/src/infra/jwt.ts` (`sessionCookie` and `clearCookie`, currently lines 30-36)
- Test: `api/tests/infra/jwt.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: when `LOCAL_DEV=1`, the `Secure` attribute is omitted from both cookies. Everything else is unchanged.

- [ ] **Step 1: Write the failing test**

```ts
it('omits Secure only when LOCAL_DEV is set', () => {
  vi.stubEnv('LOCAL_DEV', '1');
  expect(sessionCookie('tok')).not.toContain('Secure');
  expect(clearCookie()).not.toContain('Secure');
});

it('sets Secure by default', () => {
  vi.unstubAllEnvs();
  expect(sessionCookie('tok')).toContain('Secure');
  expect(clearCookie()).toContain('Secure');
});

it('keeps HttpOnly and SameSite even in local dev', () => {
  vi.stubEnv('LOCAL_DEV', '1');
  const cookie = sessionCookie('tok');
  expect(cookie).toContain('HttpOnly');
  expect(cookie).toContain('SameSite=Lax');
});
```

- [ ] **Step 2: Run the test and watch it fail**

Run: `cd api && npx vitest run tests/infra/jwt.test.ts`
Expected: FAIL — `Secure` is present unconditionally.

- [ ] **Step 3: Make the flag conditional**

```ts
/**
 * Secure is dropped only for local HTTP runs. HttpOnly and SameSite stay in
 * both cases: this weakens transport, never scripting or cross-site access.
 */
function secureFlag(): string {
  return process.env.LOCAL_DEV === '1' ? '' : ' Secure;';
}

export function sessionCookie(token: string): string {
  return `session=${token}; HttpOnly;${secureFlag()} SameSite=Lax; Path=/; Max-Age=${THIRTY_DAYS_SECONDS}`;
}

export function clearCookie(): string {
  return `session=; HttpOnly;${secureFlag()} SameSite=Lax; Path=/; Max-Age=0`;
}
```

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `cd api && npx vitest run && npx tsc --noEmit`
Expected: PASS, 252 passed / 1 skipped.

- [ ] **Step 5: Commit**

```
git add api/src/infra/jwt.ts api/tests/infra/jwt.test.ts
git commit -m "feat: allow non-Secure session cookie for local HTTP runs"
```

---

## Task 3: Emulator, settings and run scripts

**Files:**
- Create: `docker-compose.yml`, `.env.example`, `api/local.settings.json.example`
- Modify: `api/package.json` (scripts), `.gitignore`

**Interfaces:**
- Consumes: nothing.
- Produces: `docker compose up -d cosmos` starts the emulator on `http://localhost:8081`. `npm run provision` (in `api/`) creates the containers. Later tasks assume `PUBLIC_BASE_URL=http://localhost:4280`.

- [ ] **Step 1: Write `docker-compose.yml` at the repo root**

```yaml
services:
  cosmos:
    image: mcr.microsoft.com/cosmosdb/linux/azure-cosmos-emulator:vnext-preview
    container_name: badminton-cosmos
    environment:
      PROTOCOL: http
    ports:
      - "8081:8081"
    healthcheck:
      test: ["CMD", "curl", "-sf", "http://localhost:8080/ready"]
      interval: 5s
      timeout: 3s
      retries: 30
```

The emulator exposes a readiness probe on 8080 and the gateway on 8081; only 8081 needs publishing.

- [ ] **Step 2: Write `api/.env.example`**

It lives in `api/`, not the repo root: that is the working directory for both the tsx scripts and the Functions host, and `--env-file=.env` resolves relative to the current directory. docker-compose needs none of these values.

```
# Local demo settings. Copy to api/.env — it is gitignored.
# This Cosmos key is the emulator's public well-known key, not a secret.
COSMOS_ENDPOINT=http://localhost:8081
COSMOS_KEY=C2y6yDjf5/R+ob0N8A7Cgv30VRDJIWEHLM+4QDU5DE2nQ9nDuVTqobD4b8mGGyPMbIZnqyMsEcaGQy67XIw/Jw==
JWT_SECRET=local-dev-secret-at-least-32-characters-long
PUBLIC_BASE_URL=http://localhost:4280
CRON_SECRET=local-cron-secret
EMAIL_TRANSPORT=console
LOCAL_DEV=1
ADMIN_EMAILS=admin@example.com
```

- [ ] **Step 3: Write `api/local.settings.json.example`**

```json
{
  "IsEncrypted": false,
  "Values": {
    "FUNCTIONS_WORKER_RUNTIME": "node",
    "AzureWebJobsStorage": "",
    "COSMOS_ENDPOINT": "http://localhost:8081",
    "COSMOS_KEY": "C2y6yDjf5/R+ob0N8A7Cgv30VRDJIWEHLM+4QDU5DE2nQ9nDuVTqobD4b8mGGyPMbIZnqyMsEcaGQy67XIw/Jw==",
    "JWT_SECRET": "local-dev-secret-at-least-32-characters-long",
    "PUBLIC_BASE_URL": "http://localhost:4280",
    "CRON_SECRET": "local-cron-secret",
    "EMAIL_TRANSPORT": "console",
    "LOCAL_DEV": "1",
    "ADMIN_EMAILS": "admin@example.com"
  }
}
```

- [ ] **Step 4: Add scripts to `api/package.json`**

Add to the `scripts` object, keeping every existing entry:

```json
"provision": "node --env-file=.env --import tsx scripts/provision.ts",
"seed": "node --env-file=.env --import tsx scripts/seed.ts",
"test:integration": "vitest run --config vitest.integration.config.ts"
```

**Do not write `COSMOS_EMULATOR=1 vitest ...`.** On Windows npm runs scripts through cmd.exe, where a `VAR=1 cmd` prefix is a syntax error — and Windows is where this demo runs. `node --env-file=.env --import tsx` was verified working on Node 24 in this worktree before this plan was amended.

The integration run gets its own config (created in Task 5) rather than env-loading in the shared `vitest.config.ts`. That separation is load-bearing: several unit tests assert what happens when `JWT_SECRET` and the Brevo keys are **absent**, so loading `.env` for the whole suite would break passing tests in a way that looks like a code defect.

- [ ] **Step 5: Add `.local/` and `.env` to `.gitignore`**

Append two lines to the existing `.gitignore`:

```
.env
.local/
```

- [ ] **Step 6: Verify the whole path end to end**

```
docker compose up -d cosmos
# wait for the healthcheck to report healthy, then:
cd api && cp .env.example .env && cp local.settings.json.example local.settings.json && npm run provision
```

Expected output: `database ready: badminton` followed by seven `container ready:` lines.

Report the actual output. If provisioning fails, that is a blocker — report it rather than working around it.

- [ ] **Step 7: Commit**

```
git add docker-compose.yml api/.env.example api/local.settings.json.example api/package.json .gitignore
git commit -m "feat: docker-compose Cosmos emulator and local settings templates"
```

---

## Task 4: Seed script

**Files:**
- Create: `api/scripts/seed.ts`
- Test: manual — run it twice and confirm idempotence.

**Interfaces:**
- Consumes: `CONTAINER_SPECS` and the `containers` accessor from `api/src/infra/cosmos.js`; `PlayerDoc`, `SlotDoc` from `api/src/domain/types.js`.
- Produces: the demo dataset every later task and the walkthrough rely on — `admin@example.com` (admin, approved) plus eight ranked players, two categories, one venue, and two slots.

**The detail that will bite you:** logging in resolves an email through the `emailIndex` container, not by scanning `players`. A seeded player with no index row can never receive a magic link. Every seeded player needs **both** documents, and the index row needs `claimedAt` (see `registerPlayer` in `api/src/services/playerService.ts` for the exact shape — read it before writing this).

- [ ] **Step 1: Write the script**

```ts
import { containers } from '../src/infra/cosmos.js';
import type { CategoryDoc, EmailIndexDoc, PlayerDoc, SlotDoc, VenueDoc } from '../src/domain/types.js';

const PLAYERS: Array<{ name: string; email: string; rank: number; isAdmin: boolean }> = [
  { name: 'Ada (admin)', email: 'admin@example.com', rank: 6, isAdmin: true },
  { name: 'Bo',    email: 'bo@example.com',    rank: 2,  isAdmin: false },
  { name: 'Cleo',  email: 'cleo@example.com',  rank: 3,  isAdmin: false },
  { name: 'Dev',   email: 'dev@example.com',   rank: 10, isAdmin: false },
  { name: 'Eze',   email: 'eze@example.com',   rank: 14, isAdmin: false },
  { name: 'Fay',   email: 'fay@example.com',   rank: 50, isAdmin: false },
  { name: 'Gus',   email: 'gus@example.com',   rank: 51, isAdmin: false },
  { name: 'Hana',  email: 'hana@example.com',  rank: 55, isAdmin: false },
  { name: 'Ivo',   email: 'ivo@example.com',   rank: 60, isAdmin: false },
];

function daysFromNow(days: number, hour: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString();
}

async function seed(): Promise<void> {
  // CategoryDoc requires sortOrder and VenueDoc requires defaultCourtCount —
  // both are non-optional in types.ts, and createSlot falls back to the venue's
  // defaultCourtCount when a request omits courtCount.
  const categories: CategoryDoc[] = [
    { id: 'cat-advanced', name: 'Advanced', sortOrder: 1 },
    { id: 'cat-intermediate', name: 'Intermediate', sortOrder: 2 },
  ];
  for (const c of categories) await containers.categories.items.upsert(c);

  const venue: VenueDoc = { id: 'venue-a', name: 'Riverside Sports Hall', defaultCourtCount: 2 };
  await containers.venues.items.upsert(venue);

  for (const p of PLAYERS) {
    const id = `p_${p.email.split('@')[0]}`;
    const player: PlayerDoc = {
      id,
      name: p.name,
      email: p.email.toLowerCase(),
      status: 'APPROVED',
      rank: p.rank,
      categoryId: p.rank <= 15 ? 'cat-advanced' : 'cat-intermediate',
      isAdmin: p.isAdmin,
      createdAt: new Date().toISOString(),
    };
    await containers.players.items.upsert(player);

    // Both documents, always. Sign-in resolves an address through emailIndex,
    // never by scanning players — a seeded player with no index row can never
    // receive a magic link, and the failure looks like "the link was never sent"
    // rather than anything pointing at the seed.
    const index: EmailIndexDoc = {
      id: p.email.toLowerCase(),
      email: p.email.toLowerCase(),
      playerId: id,
      claimedAt: new Date().toISOString(),
    };
    await containers.emailIndex.items.upsert(index);
    console.log(`player ready: ${p.email} (rank ${p.rank}${p.isAdmin ? ', admin' : ''})`);
  }

  const slots: SlotDoc[] = [
    {
      id: `slot_${daysFromNow(7, 18).replace(/[:.]/g, '')}_venue-a`,
      venueId: 'venue-a', venueName: 'Riverside Sports Hall',
      startsAt: daysFromNow(7, 18), endsAt: daysFromNow(7, 20),
      courtCount: 2, maxPerCourt: 5, minPerCourt: 4,
      status: 'OPEN', allocatedAt: null, courtsReleased: 0, bookings: [],
    },
    {
      id: `slot_${daysFromNow(14, 18).replace(/[:.]/g, '')}_venue-a`,
      venueId: 'venue-a', venueName: 'Riverside Sports Hall',
      startsAt: daysFromNow(14, 18), endsAt: daysFromNow(14, 20),
      courtCount: 1, maxPerCourt: 5, minPerCourt: 4,
      status: 'OPEN', allocatedAt: null, courtsReleased: 0, bookings: [],
    },
  ];

  for (const slot of slots) {
    await containers.slots.items.upsert(slot);
    console.log(`slot ready: ${slot.startsAt} (${slot.courtCount} courts, capacity ${slot.courtCount * slot.maxPerCourt})`);
  }
}

await seed();
```

The `PlayerDoc` literal above is complete and correct against `api/src/domain/types.ts` — `phone`, `approvedAt` and `approvedBy` are the only other fields and all three are optional. `EmailIndexDoc`'s `claimedAt` field was added by the registration-race fix; confirm its exact name in `types.ts` and match it, because a seeded index row missing it will be treated as a legacy row.

- [ ] **Step 2: Run the seed**

Run: `cd api && npm run seed`
Expected: two categories, one venue, nine `player ready:` lines, two `slot ready:` lines.

- [ ] **Step 3: Run it again to prove idempotence**

Run: `cd api && npm run seed`
Expected: identical output, no errors. `upsert` makes re-running safe; the slot ids are derived from the date so a same-day re-run targets the same documents.

- [ ] **Step 4: Confirm type-checking covers the script**

Run: `cd api && npx tsc --noEmit`
Expected: clean. `scripts/**/*.ts` is already in `tsconfig.json`'s `include`, so a wrong field name here is a compile error, not a runtime surprise.

- [ ] **Step 5: Commit**

```
git add api/scripts/seed.ts
git commit -m "feat: seed script for the local demo dataset"
```

---

## Task 5: Make the race test prove something

The last-seat race test now runs against the emulator and passes. But if both bookings happen to serialize, it passes without any conflict ever occurring — the assertion holds either way. A test that can pass vacuously is not evidence.

**Files:**
- Modify: `api/tests/integration/etag.test.ts`
- Create: `api/vitest.integration.config.ts`
- Test: itself.

**Interfaces:**
- Consumes: `withEtagRetry`, `readSlot`, `writeSlot` from `api/src/infra/cosmos.js`; `applyBooking` from `api/src/domain/booking.js`.
- Produces: nothing other tasks consume.

- [ ] **Step 1: Create `api/vitest.integration.config.ts`**

```ts
import { defineConfig } from 'vitest/config';

/**
 * Separate from vitest.config.ts on purpose. Several unit tests assert what
 * happens when JWT_SECRET or the Brevo keys are ABSENT, so loading .env for
 * the whole suite would break passing tests and look like a code defect.
 * Only the integration run wants real credentials.
 */
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.test.ts'],
    env: { COSMOS_EMULATOR: '1' },
    setupFiles: ['./tests/integration/load-env.ts'],
  },
});
```

And `api/tests/integration/load-env.ts`:

```ts
// Node 20.6+ built-in; no dotenv dependency needed.
try {
  process.loadEnvFile('.env');
} catch {
  // No .env — the COSMOS_EMULATOR gate below will skip these tests anyway.
}
```

Confirm the `env` and `setupFiles` keys work on the installed Vitest version (2.1.9) and adjust if the API differs — report what you found either way.

- [ ] **Step 2: Add a test that proves the emulator enforces `If-Match`**

This is the mechanism the whole design rests on, and until now nothing asserted it:

```ts
it('rejects a stale write with 412, which is what makes the retry meaningful', async () => {
  const probeId = `slot_probe_${Date.now()}`;
  await containers.slots.items.upsert({ ...baseSlot(probeId), bookings: [] });

  const first = await readSlot(probeId);
  const staleEtag = first!._etag!;

  await writeSlot({ ...first!, courtsReleased: 1 }, staleEtag);

  await expect(writeSlot({ ...first!, courtsReleased: 2 }, staleEtag)).rejects.toMatchObject({ code: 412 });
});
```

Extract the slot literal in the existing `beforeAll` into a `baseSlot(id: string): SlotDoc` helper so both tests use it, rather than duplicating the literal.

- [ ] **Step 3: Make the race test assert a conflict actually happened**

Count retries by counting reads. Two concurrent bookers that never collide read twice in total; a genuine 412 forces a third read:

```ts
it('gives the last seat to exactly one of two simultaneous bookers', async () => {
  let reads = 0;

  const book = (playerId: string) =>
    withEtagRetry<SlotDoc>(
      async () => {
        reads++;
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
  // Three reads means one booker's write lost the etag race and retried
  // against fresh state. Two means they serialised and this run proved
  // nothing about concurrency — see the 412 test above for the mechanism.
  console.log(`race reads: ${reads}${reads > 2 ? ' (conflict observed)' : ' (serialised this run)'}`);
});
```

Do **not** assert `reads > 2`. Whether the two requests collide is genuinely timing-dependent, and a test that fails intermittently on a correct system is worse than one that logs. The 412 test is what pins the mechanism; this one pins the outcome.

- [ ] **Step 4: Run against the emulator**

Run: `cd api && npm run test:integration` (with the emulator up and provisioned)
Expected: 2 passed. Note in your report which branch the race log printed.

- [ ] **Step 5: Confirm the gate still works**

Run: `cd api && npx vitest run tests/integration` (without `COSMOS_EMULATOR=1`)
Expected: both tests skipped, not failed.

- [ ] **Step 6: Commit**

```
git add api/tests/integration/etag.test.ts api/vitest.integration.config.ts api/tests/integration/load-env.ts
git commit -m "test: assert the emulator enforces If-Match, not just the outcome"
```

---

## Task 6: Web shell, router and API client

**Files:**
- Create: `web/index.html`, `web/app.js`, `web/api.js`, `web/style.css`
- Create: `web/pages/sign-in.js`, `web/pages/slots.js`, `web/pages/admin.js` — **placeholders only** (see Step 5)
- Modify: `web/package.json`
- Test: manual — `swa start` serves the shell and `/api/me` returns 401 when signed out.

**Interfaces:**
- Consumes: the API surface in spec §8.
- Produces: `api.js` exports `get(path)`, `post(path, body)`, `del(path)`, `patch(path, body)` — each returns the parsed JSON body and throws `ApiError { status, detail }` on a non-2xx. `app.js` exports `navigate(path)` and `render(el)`. Tasks 7-9 import these; do not reinvent them.

- [ ] **Step 1: Write `web/api.js`**

```js
export class ApiError extends Error {
  constructor(status, detail) {
    super(detail || `request failed (${status})`);
    this.status = status;
    this.detail = detail;
  }
}

async function request(method, path, body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });

  if (res.status === 204) return null;

  const text = await res.text();
  const data = text ? JSON.parse(text) : null;

  // problem() in api/src/infra/http.ts returns { error: message } — this is the
  // only field carrying the reason, so read it and nothing else.
  if (!res.ok) throw new ApiError(res.status, data?.error ?? text);
  return data;
}

export const get = (path) => request('GET', path);
export const post = (path, body) => request('POST', path, body);
export const patch = (path, body) => request('PATCH', path, body);
export const del = (path) => request('DELETE', path);
```

`credentials: 'same-origin'` matters: the session is an `HttpOnly` cookie, so every authenticated call depends on it being sent.

- [ ] **Step 2: Write `web/index.html`**

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Badminton Booking</title>
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body>
    <header><h1>Badminton Booking</h1><nav id="nav"></nav></header>
    <main id="app">Loading…</main>
    <script type="module" src="/app.js"></script>
  </body>
</html>
```

- [ ] **Step 3: Write `web/app.js`**

```js
import { get, post, ApiError } from '/api.js';

let me = null;

export function navigate(path) {
  history.pushState({}, '', path);
  route();
}

export function render(node) {
  const app = document.getElementById('app');
  app.replaceChildren(node);
}

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  node.append(...children.flat().filter((c) => c != null));
  return node;
}

async function loadMe() {
  try {
    me = await get('/me');
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) me = null;
    else throw e;
  }
  return me;
}

function drawNav() {
  const nav = document.getElementById('nav');
  if (!me) return nav.replaceChildren();
  const links = [el('a', { href: '/', onclick: linkTo('/') }, 'Slots')];
  if (me.isAdmin && me.status === 'APPROVED') {
    links.push(el('a', { href: '/admin', onclick: linkTo('/admin') }, 'Admin'));
  }
  links.push(el('button', { onclick: async () => { await post('/auth/logout'); me = null; navigate('/sign-in'); } }, 'Sign out'));
  nav.replaceChildren(...links);
}

function linkTo(path) {
  return (event) => { event.preventDefault(); navigate(path); };
}

async function route() {
  await loadMe();
  drawNav();
  const path = location.pathname;

  if (!me) {
    const { signInPage } = await import('/pages/sign-in.js');
    return render(signInPage());
  }
  if (me.status !== 'APPROVED') {
    const { statusPage } = await import('/pages/sign-in.js');
    return render(statusPage(me));
  }
  if (path.startsWith('/admin')) {
    const { adminPage } = await import('/pages/admin.js');
    return render(await adminPage());
  }
  const { slotsPage, slotDetailPage } = await import('/pages/slots.js');
  const match = path.match(/^\/slots\/(.+)$/);
  return render(match ? await slotDetailPage(match[1]) : await slotsPage());
}

window.addEventListener('popstate', route);
route();
```

**Why `/sign-in` must exist:** `api/src/routes/auth.ts` redirects to `${PUBLIC_BASE_URL}/sign-in?error=missing` or `?error=expired` when a magic link is bad. Without that route a failed login lands on a 404.

- [ ] **Step 4: Write `web/style.css`**

```css
:root { color-scheme: light dark; --gap: 1rem; }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, sans-serif; }
header { display: flex; justify-content: space-between; align-items: center;
         gap: var(--gap); padding: var(--gap); border-bottom: 1px solid #8884; }
header h1 { font-size: 1.1rem; margin: 0; }
nav { display: flex; gap: var(--gap); align-items: center; }
main { padding: var(--gap); max-width: 60rem; margin: 0 auto; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 0.4rem 0.6rem; border-bottom: 1px solid #8884; }
button { font: inherit; padding: 0.3rem 0.7rem; cursor: pointer; }
.error { color: #b00; } .muted { opacity: 0.7; }
.card { border: 1px solid #8884; border-radius: 6px; padding: var(--gap); margin-bottom: var(--gap); }
```

- [ ] **Step 5: Create the three page modules as placeholders**

`app.js`'s router dynamically imports `/pages/sign-in.js`, `/pages/slots.js` and `/pages/admin.js`. Tasks 7, 8 and 9 write the real ones, but without stubs this task's own verification cannot run — a dynamic import of a missing module fails at runtime, and the page stays blank. Create each exporting the exact names the router imports, so Tasks 7-9 replace a file rather than create one:

`web/pages/sign-in.js`:
```js
import { el } from '/app.js';
export const signInPage = () => el('p', {}, 'Sign-in page — Task 7.');
export const statusPage = (me) => el('p', {}, `Status page — Task 7. (${me.status})`);
```

`web/pages/slots.js`:
```js
import { el } from '/app.js';
export const slotsPage = async () => el('p', {}, 'Slot list — Task 8.');
export const slotDetailPage = async (id) => el('p', {}, `Slot detail — Task 8. (${id})`);
```

`web/pages/admin.js`:
```js
import { el } from '/app.js';
export const adminPage = async () => el('p', {}, 'Admin — Task 9.');
```

Keep the `async` on the ones the router awaits, so the real versions are a drop-in replacement.

- [ ] **Step 6: Update `web/package.json` so the build copies everything**

```json
{
  "name": "badminton-web",
  "private": true,
  "scripts": {
    "build": "node -e \"const fs=require('fs');fs.rmSync('dist',{recursive:true,force:true});fs.cpSync('.','dist',{recursive:true,filter:(s)=>!s.includes('node_modules')&&!s.includes('dist')&&!s.endsWith('package.json')})\""
  }
}
```

The previous script copied only `index.html`, which would silently ship a UI with no JavaScript.

- [ ] **Step 7: Verify the shell serves**

Run `npx @azure/static-web-apps-cli start web --api-location api` from the repo root, open `http://localhost:4280`, and confirm the placeholder text renders (not a blank page) and the network tab shows `/api/me` returning 401. A blank page means a dynamic import failed — check the console.

If `swa` cannot start the API, confirm Azure Functions Core Tools is installed (`func --version`, needs v4). Report the exact failure rather than working around it.

- [ ] **Step 8: Commit**

```
git add web/
git commit -m "feat: web shell, client-side router and API client"
```

---

## Task 7: Sign-in and pending states

**Files:**
- Create: `web/pages/sign-in.js`
- Test: manual, driven by the magic link printed to the Functions terminal.

**Interfaces:**
- Consumes: `post` from `/api.js`; `el` from `/app.js`.
- Produces: `signInPage()` and `statusPage(me)`, both returning a DOM node. `app.js` already imports these names.

- [ ] **Step 1: Write the page**

```js
import { post } from '/api.js';
import { el } from '/app.js';

const MESSAGES = {
  missing: 'That link had no token in it. Ask for a new one.',
  expired: 'That link has expired or was already used. Ask for a new one.',
};

export function signInPage() {
  const error = new URLSearchParams(location.search).get('error');
  const status = el('p', { class: 'muted' }, error ? MESSAGES[error] ?? 'Sign-in failed.' : '');
  if (error) status.className = 'error';

  const input = el('input', { type: 'email', required: 'required', placeholder: 'you@example.com' });

  const form = el('form', {
    onsubmit: async (event) => {
      event.preventDefault();
      await post('/auth/request-link', { email: input.value });
      status.className = 'muted';
      status.textContent = 'If that address is registered, a sign-in link is on its way. In this demo it is printed in the API terminal and saved under .local/mail/.';
    },
  }, input, ' ', el('button', { type: 'submit' }, 'Email me a link'));

  return el('div', { class: 'card' }, el('h2', {}, 'Sign in'), form, status);
}

export function statusPage(me) {
  const text = {
    PENDING: 'Your registration is awaiting admin approval. You will be able to book once an admin approves you and sets your rank.',
    REJECTED: 'Your registration was not approved. Contact a club admin if you think that is a mistake.',
    DEACTIVATED: 'Your account has been deactivated. Contact a club admin.',
  }[me.status] ?? `Your account status is ${me.status}.`;

  return el('div', { class: 'card' }, el('h2', {}, `Hello, ${me.name}`), el('p', {}, text));
}
```

The response is deliberately identical whether or not the address is registered — `requestLink` always returns `{ sent: true }` so the endpoint cannot be used to enumerate members. The copy must not imply the address was found.

- [ ] **Step 2: Sign in end to end**

With the emulator up, seeded, and `swa start` running: enter `admin@example.com`, find the link in the Functions terminal (or the newest file in `.local/mail/`), open it, and confirm you land on the slot list as an approved admin.

- [ ] **Step 3: Check the failure paths**

Open `http://localhost:4280/api/auth/callback?token=nonsense` and confirm you are redirected to `/sign-in?error=expired` and see the message. Then visit `/sign-in?error=missing`.

- [ ] **Step 4: Check the pending state**

Register a new address through `POST /api/register` (curl is fine), sign in as that person, and confirm the "awaiting admin approval" card renders rather than the slot list.

- [ ] **Step 5: Commit**

```
git add web/pages/sign-in.js
git commit -m "feat: sign-in page and non-approved status states"
```

---

## Task 8: Player pages

**Files:**
- Create: `web/pages/slots.js`
- Test: manual, against the seeded data.

**Interfaces:**
- Consumes: `get`, `post`, `del`, `ApiError` from `/api.js`; `el`, `navigate` from `/app.js`.
- Produces: `slotsPage()` and `slotDetailPage(id)`, both async, both returning a DOM node. `app.js` already imports these names.

- [ ] **Step 1: Write the list and detail pages**

```js
import { get, post, del, ApiError } from '/api.js';
import { el, navigate } from '/app.js';

const when = (iso) => new Date(iso).toLocaleString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short',
  hour: '2-digit', minute: '2-digit',
});

export async function slotsPage() {
  const [{ slots }, { bookings }] = await Promise.all([get('/slots'), get('/me/bookings')]);
  const mine = new Map(bookings.map((b) => [b.id, b]));

  const rows = slots.map((s) => {
    const booking = mine.get(s.id);
    const yours = booking
      ? booking.yourStatus === 'CONFIRMED'
        ? booking.yourCourt ? `Confirmed — court ${booking.yourCourt}` : 'Confirmed'
        : `Waiting list #${booking.waitlistPosition}`
      : '';
    return el('tr', { onclick: () => navigate(`/slots/${s.id}`), style: 'cursor:pointer' },
      el('td', {}, when(s.startsAt)),
      el('td', {}, s.venueName),
      el('td', {}, `${s.confirmed}/${s.capacity}${s.waiting ? ` (+${s.waiting} waiting)` : ''}`),
      el('td', {}, s.status),
      el('td', {}, yours));
  });

  return el('div', {},
    el('h2', {}, 'Upcoming slots'),
    el('table', {},
      el('thead', {}, el('tr', {},
        el('th', {}, 'When'), el('th', {}, 'Venue'), el('th', {}, 'Booked'),
        el('th', {}, 'Status'), el('th', {}, 'You'))),
      el('tbody', {}, rows)));
}

export async function slotDetailPage(id) {
  const slot = await get(`/slots/${id}`);
  const message = el('p', { class: 'muted' }, '');

  const act = (fn) => async () => {
    try {
      await fn();
      navigate(`/slots/${id}`);
    } catch (e) {
      message.className = 'error';
      message.textContent = e instanceof ApiError ? e.detail : String(e);
    }
  };

  const actions = [];
  if (!slot.yourStatus) {
    actions.push(el('button', { onclick: act(() => post(`/slots/${id}/book`)) }, 'Book this slot'));
  } else {
    actions.push(el('button', { onclick: act(() => del(`/slots/${id}/booking`)) }, 'Withdraw'));
  }

  const yours = slot.yourStatus === 'CONFIRMED'
    ? slot.yourCourt ? `You are confirmed, on court ${slot.yourCourt}.` : 'You are confirmed. Courts are assigned when the slot fills.'
    : slot.yourStatus === 'WAITLISTED' ? `You are number ${slot.waitlistPosition} on the waiting list.`
    : 'You have not booked this slot.';

  const mates = slot.courtMates.length
    ? el('div', { class: 'card' }, el('h3', {}, `On your court`), el('ul', {}, slot.courtMates.map((m) => el('li', {}, m))))
    : null;

  return el('div', {},
    el('h2', {}, `${slot.venueName} — ${when(slot.startsAt)}`),
    el('p', { class: 'muted' },
      `${slot.confirmed} of ${slot.capacity} booked across ${slot.courtCount} court(s). `
      + `Withdrawals close ${when(slot.cutoffAt)}.`),
    el('p', {}, yours),
    el('div', {}, actions),
    message,
    mates);
}
```

Players see only their own court's members — `courtMates` is what the API returns for exactly that reason (spec §15.2). Do not add a view of the full roster to this page; that is admin-only data and the API deliberately withholds it.

- [ ] **Step 2: Book past capacity and watch the waitlist appear**

The seeded second slot has 1 court × 5 = capacity 5. Sign in as six different seeded players in turn (a private window per player avoids cookie collisions) and book. The sixth must show a waiting-list position, and the fifth booking must trigger allocation — check the Functions terminal for the `SLOT_ALLOCATED` emails.

- [ ] **Step 3: Confirm allocation grouped by rank**

After the slot fills, confirm the court assignment groups near ranks together rather than by booking order. With the seeded ranks (2, 3, 10, 14, 50, 51, 55, 60) on a 2-court slot, courts should split roughly at the rank gap, not down the middle of the booking sequence.

- [ ] **Step 4: Withdraw and confirm promotion**

Withdraw a confirmed player and confirm the waitlisted player is promoted and emailed.

- [ ] **Step 5: Commit**

```
git add web/pages/slots.js
git commit -m "feat: player slot list, detail, booking and withdrawal"
```

---

## Task 9: Admin pages

**Files:**
- Create: `web/pages/admin.js`
- Test: manual.

**Interfaces:**
- Consumes: `get`, `post`, `patch`, `del`, `ApiError` from `/api.js`; `el`, `navigate` from `/app.js`.
- Produces: `adminPage()`, async, returning a DOM node. `app.js` already imports this name.

- [ ] **Step 1: Write the admin page**

```js
import { get, post, ApiError } from '/api.js';
import { el, navigate } from '/app.js';

const when = (iso) => new Date(iso).toLocaleString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short',
  hour: '2-digit', minute: '2-digit',
});

function section(title, ...body) {
  return el('section', { class: 'card' }, el('h2', {}, title), ...body);
}

async function playersSection(reload) {
  const { players } = await get('/manage/players');
  const message = el('p', { class: 'muted' }, '');

  const run = async (fn) => {
    try { await fn(); reload(); }
    catch (e) { message.className = 'error'; message.textContent = e instanceof ApiError ? e.detail : String(e); }
  };

  const rows = players.map((p) => {
    const rank = el('input', { type: 'number', min: '1', value: p.rank ?? '', style: 'width:5rem' });
    const buttons = [];
    if (p.status === 'PENDING') {
      buttons.push(el('button', {
        onclick: () => run(() => post(`/manage/players/${p.id}`, {
          action: 'approve', rank: Number(rank.value), categoryId: 'cat-intermediate',
        })),
      }, 'Approve'));
      buttons.push(el('button', { onclick: () => run(() => post(`/manage/players/${p.id}`, { action: 'reject' })) }, 'Reject'));
    } else if (p.status === 'APPROVED') {
      buttons.push(el('button', {
        onclick: () => run(() => post(`/manage/players/${p.id}`, { action: 'edit', rank: Number(rank.value) })),
      }, 'Save rank'));
      buttons.push(el('button', { onclick: () => run(() => post(`/manage/players/${p.id}`, { action: 'deactivate' })) }, 'Deactivate'));
    }
    return el('tr', {},
      el('td', {}, p.name), el('td', {}, p.email), el('td', {}, p.status),
      el('td', {}, rank), el('td', {}, buttons));
  });

  return section('Players',
    el('table', {}, el('thead', {}, el('tr', {},
      el('th', {}, 'Name'), el('th', {}, 'Email'), el('th', {}, 'Status'),
      el('th', {}, 'Rank'), el('th', {}, ''))), el('tbody', {}, rows)),
    message);
}

async function slotsSection(reload) {
  const { slots } = await get('/slots');
  const message = el('p', { class: 'muted' }, '');

  const startsAt = el('input', { type: 'datetime-local' });
  const endsAt = el('input', { type: 'datetime-local' });
  const courts = el('input', { type: 'number', min: '1', value: '2', style: 'width:4rem' });

  const create = el('button', {
    onclick: async () => {
      try {
        await post('/manage/slots', {
          venueId: 'venue-a',
          startsAt: new Date(startsAt.value).toISOString(),
          endsAt: new Date(endsAt.value).toISOString(),
          courtCount: Number(courts.value),
        });
        reload();
      } catch (e) {
        message.className = 'error';
        message.textContent = e instanceof ApiError ? e.detail : String(e);
      }
    },
  }, 'Create slot');

  const rows = slots.map((s) => el('tr', {},
    el('td', {}, when(s.startsAt)), el('td', {}, s.venueName),
    el('td', {}, `${s.confirmed}/${s.capacity}`), el('td', {}, s.status),
    el('td', {}, el('button', { onclick: () => navigate(`/admin/slots/${s.id}`) }, 'Roster'))));

  return section('Slots',
    el('div', {}, 'Starts ', startsAt, ' Ends ', endsAt, ' Courts ', courts, ' ', create),
    message,
    el('table', {}, el('thead', {}, el('tr', {},
      el('th', {}, 'When'), el('th', {}, 'Venue'), el('th', {}, 'Booked'),
      el('th', {}, 'Status'), el('th', {}, ''))), el('tbody', {}, rows)));
}

async function rosterSection(slotId, reload) {
  const { roster, ...slot } = await get(`/manage/slots/${slotId}/roster`);
  const message = el('p', { class: 'muted' }, '');

  const run = async (body) => {
    try { await post(`/manage/slots/${slotId}/roster/actions`, body); reload(); }
    catch (e) { message.className = 'error'; message.textContent = e instanceof ApiError ? e.detail : String(e); }
  };

  const rows = roster.map((r) => {
    const court = el('input', { type: 'number', min: '1', value: r.court ?? '', style: 'width:4rem' });
    return el('tr', {},
      el('td', {}, r.name), el('td', {}, String(r.rank ?? '—')), el('td', {}, r.status),
      el('td', {}, court), el('td', {}, r.pinned ? 'pinned' : ''),
      el('td', {},
        el('button', { onclick: () => run({ kind: 'move', playerId: r.playerId, court: Number(court.value) }) }, 'Move'),
        el('button', { onclick: () => run({ kind: 'remove', playerId: r.playerId }) }, 'Remove'),
        r.status === 'WAITLISTED'
          ? el('button', { onclick: () => run({ kind: 'promote', playerId: r.playerId }) }, 'Promote')
          : el('button', { onclick: () => run({ kind: 'demote', playerId: r.playerId }) }, 'Demote')));
  });

  return section(`Roster — ${when(slot.startsAt)}`,
    el('p', { class: 'muted' }, `${slot.confirmed}/${slot.capacity} confirmed, ${slot.courtCount} court(s), status ${slot.status}.`),
    el('div', {},
      el('button', { onclick: () => run({ kind: 'reallocate' }) }, 'Reallocate'),
      el('button', { onclick: () => run({ kind: 'clearPins' }) }, 'Clear pins')),
    message,
    el('table', {}, el('thead', {}, el('tr', {},
      el('th', {}, 'Name'), el('th', {}, 'Rank'), el('th', {}, 'Status'),
      el('th', {}, 'Court'), el('th', {}, ''), el('th', {}, ''))), el('tbody', {}, rows)));
}

export async function adminPage() {
  const reload = () => navigate(location.pathname);
  const match = location.pathname.match(/^\/admin\/slots\/(.+)$/);
  if (match) return rosterSection(match[1], reload);

  const [players, slots] = await Promise.all([playersSection(reload), slotsSection(reload)]);
  return el('div', {}, players, slots);
}
```

Check the actual request body each admin route expects (`api/src/routes/admin-players.ts`, `admin-slots.ts`, `admin-roster.ts`) and match it exactly — field names above are from the spec, and the routes are authoritative. Report any discrepancy rather than changing the route.

**Two different `/admin` namespaces — do not unify them.** The API paths are `/api/manage/...`, because the Azure Functions host reserves the `admin` route prefix for its own management API and refuses to register any function route beginning with it. The *browser* route is still `/admin/slots/{id}`: that is the SPA's own URL space, served by the static host and never seen by Functions, and `app.js` routes on `path.startsWith('/admin')`. So `navigate('/admin/slots/…')` is correct and `get('/manage/slots/…/roster')` is correct, in the same file, three lines apart. Changing either to match the other breaks something.

- [ ] **Step 2: Approve a pending registration**

Register a new address, approve it from the admin page with a rank, and confirm that player can then sign in and book.

- [ ] **Step 3: Exercise the roster actions**

On a filled slot: move a player between courts (confirm the pin sticks and a `COURT_CHANGED` email appears in the terminal), remove someone (confirm a waitlisted player is promoted), and use Reallocate.

- [ ] **Step 4: Confirm a rejected action shows its error**

Try to move a player to a court number higher than the slot's court count. The API returns a clear error; confirm it appears in the page rather than failing silently.

- [ ] **Step 5: Commit**

```
git add web/pages/admin.js
git commit -m "feat: admin pages for players, slots and roster actions"
```

---

## Task 10: Demo walkthrough and README

**Files:**
- Modify: `README.md`
- Test: follow your own instructions from a clean state.

**Interfaces:**
- Consumes: everything above.
- Produces: the documented path a reader follows to see the demo.

- [ ] **Step 1: Add a "Run the demo locally" section to `README.md`**

Place it directly after the "Status: not deployed yet" section. It must cover, in order: prerequisites (Docker, Node 20, `npm i -g azure-functions-core-tools@4`, `npm i -g @azure/static-web-apps-cli`); `docker compose up -d cosmos`; `cp api/local.settings.json.example api/local.settings.json`; `cd api && npm ci && npm run provision && npm run seed`; `npx swa start web --api-location api` from the repo root; then `http://localhost:4280`.

State plainly that emails are not sent — they are printed to the Functions terminal and written to `.local/mail/`, and that this is how you get a sign-in link. List the seeded accounts and their ranks, naming `admin@example.com` as the admin.

- [ ] **Step 2: Add a scripted walkthrough to the README**

A numbered sequence a reader can follow to see the whole system work: sign in as admin → create a slot with 2 courts → sign in as several players and book past capacity → observe the allocation emails and the rank grouping → withdraw someone and watch the promotion → open the admin roster and move a player → run the cutoff tick by hand with `curl -X POST http://localhost:4280/api/cron/tick -H "x-cron-secret: local-cron-secret"`.

- [ ] **Step 3: Add a troubleshooting list**

Cover the failures a first run actually hits: `func` not found; port 4280 or 8081 already in use; the emulator not yet healthy when `provision` runs (wait for the healthcheck); an empty `.local/mail/` because `EMAIL_TRANSPORT` is unset; and a sign-in loop caused by a browser that refuses the non-`Secure` cookie (check `LOCAL_DEV=1` is set).

- [ ] **Step 4: Follow your own instructions from scratch**

Stop everything, `docker compose down -v`, delete `api/local.settings.json` and `.local/`, then follow the README exactly as written. Every command must work as printed. Fix the README where it does not — this step is the test for this task, and "it worked when I did it from memory" is not passing it.

- [ ] **Step 5: Commit**

```
git add README.md
git commit -m "docs: local demo setup, walkthrough and troubleshooting"
```

---

## Self-review notes

**Spec coverage.** This plan implements no spec requirement of its own — the API already does that. It covers spec §8's surface from the client side (every player route is reachable from the UI; admin routes for categories and venues are deliberately not, since the seed provides both and adding forms for them would be scope with no demo value). §9's emails are made visible rather than sent. §7's pending-player state gets its own screen, which is what `/api/me` exists for.

**Deliberate omissions**, so a reviewer does not read them as gaps: no category/venue CRUD screens (seeded); no slot edit or cancel screens (the roster and the tick cover the interesting behaviour); no registration screen (register via `curl`, since a demo club registers by being seeded); no responsive design work beyond a max-width column.

**Known risk.** `swa start` requires Azure Functions Core Tools, which Task 6 Step 6 is the first to exercise. If it will not install on this machine, Tasks 6-10 are blocked and the fallback is to run `func start` in `api/` directly and serve `web/` with any static server, accepting that `/api` then needs a proxy or absolute URLs. Report that at Task 6 rather than discovering it at Task 10.
