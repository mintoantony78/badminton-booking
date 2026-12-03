/**
 * End-to-end tests of the HTTP API against a real MySQL database.
 *
 * Runs only under `npm run test:integration`, which points MYSQL_DATABASE at
 * the throwaway `badminton_test` database (see vitest.integration.config.ts).
 * Every table there is emptied before the suite starts.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/migrate.js';
import { closeDb, run, select, transaction } from '../../src/infra/db.js';
import { upsertPlayer, getPlayer } from '../../src/infra/players.js';
import { insertSlot, readSlot } from '../../src/infra/slots.js';
import { saveCategory, saveVenue } from '../../src/infra/taxonomy.js';
import { runTick } from '../../src/services/tickService.js';
import { opensAt } from '../../src/domain/rules.js';
import { saveBookingRules } from '../../src/infra/settings.js';
import type { BookingRules } from '../../src/domain/bookingRules.js';
import type { BookingEntry, PlayerDoc, SlotDoc } from '../../src/domain/types.js';

const TABLES = [
  'member_details', 'membership_applications', 'used_captchas',
  'bookings', 'account_lines', 'auth_tokens', 'login_rate_limits', 'outbox', 'rate_periods', 'settings', 'app_settings',
  'slots', 'players', 'venues', 'categories',
];
/**
 * The suite's booking rules: the club defaults, but with a 14-day window. With
 * the default 8 days, from Thursday evening until Friday's release nothing
 * more than a day ahead is open yet, so bookableStart() found no time and the
 * suite failed on that one evening a week.
 */
const TEST_RULES: BookingRules = { releaseWeekday: 5, releaseTime: '00:00', windowDays: 14, closeHours: 24 };
const DEV_KEY = 'integration-dev-key';
const MAIL_DIR = '.local/mail';

let server: Server;
let base = '';

beforeAll(async () => {
  if (!process.env.MYSQL_DATABASE?.endsWith('_test') && !process.env.DATABASE_URL?.includes('_test')) {
    throw new Error('refusing to run: the integration suite empties its database, which must be named *_test');
  }
  process.env.DEV_AUTH_KEY = DEV_KEY;
  process.env.EMAIL_TRANSPORT = 'console';
  process.env.JWT_SECRET = 'integration-secret-at-least-32-characters';
  process.env.CRON_SECRET = 'integration-cron';
  process.env.LOCAL_DEV = '1';
  process.env.PUBLIC_BASE_URL = 'http://localhost'; // only the path of a link is followed below
  process.env.ADMIN_EMAILS = 'boss@example.com';
  process.env.MEMBERSHIP_ALLOWED_ORIGINS = 'https://club.test';
  delete process.env.MEMBERSHIP_FRAME_ORIGINS;

  await migrate();
  await run('SET FOREIGN_KEY_CHECKS = 0');
  for (const t of TABLES) await run(`TRUNCATE TABLE ${t}`);
  await run('SET FOREIGN_KEY_CHECKS = 1');
  rmSync(MAIL_DIR, { recursive: true, force: true });

  await saveCategory({ id: 'cat-a', name: 'Advanced', sortOrder: 1 });
  await saveCategory({ id: 'cat-b', name: 'Beginner', sortOrder: 2 });
  await saveVenue({ id: 'venue-a', name: 'Hall A', defaultCourtCount: 2 });
  await saveBookingRules(TEST_RULES, 'p_admin');
  await upsertPlayer(player('admin', 6, { isAdmin: true }));
  for (const [name, rank] of Object.entries(RANKS)) await upsertPlayer(player(name, rank));

  // A fresh pool for the app: the one above was opened before the env was set.
  const { createApp } = await import('../../src/server.js');
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
  await closeDb();
});

const RANKS: Record<string, number> = { bo: 2, cleo: 3, dev: 10, eze: 14, fay: 50, gus: 51, hana: 55, ivo: 60 };

function player(name: string, rank: number, over: Partial<PlayerDoc> = {}): PlayerDoc {
  return {
    id: `p_${name}`, email: `${name}@example.com`, name, rank, categoryId: 'cat-a',
    status: 'APPROVED', isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z', ...over,
  };
}

// --- HTTP helpers ----------------------------------------------------------

const cookies = new Map<string, string>();

async function signIn(name: string): Promise<string> {
  const cached = cookies.get(name);
  if (cached) return cached;
  const res = await fetch(`${base}/api/auth/dev-login?email=${name}@example.com&key=${DEV_KEY}`, { redirect: 'manual' });
  expect(res.status).toBe(302);
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
  cookies.set(name, cookie);
  return cookie;
}

async function call(
  method: string, path: string, as: string | null, body?: unknown,
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (as) headers.cookie = await signIn(as);
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}/api${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual',
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

// --- fixtures --------------------------------------------------------------

/** A start time this test run can book: inside an open week, more than a day out. */
function bookableStart(hourOffset = 0): string {
  const now = Date.now();
  for (let h = 30; h < 24 * 8; h++) {
    const at = new Date(now + (h + hourOffset) * 3_600_000);
    at.setUTCMinutes(0, 0, 0);
    if (Date.parse(opensAt({ startsAt: at.toISOString() }, TEST_RULES)) <= now) return at.toISOString();
  }
  throw new Error('no bookable time found');
}

let slotCounter = 0;
async function makeSlot(over: Partial<SlotDoc> = {}): Promise<SlotDoc> {
  slotCounter++;
  const startsAt = over.startsAt ?? bookableStart(slotCounter * 0.01);
  const slot: SlotDoc = {
    id: `slot_it_${slotCounter}`, venueId: 'venue-a', venueName: 'Hall A',
    startsAt, endsAt: new Date(Date.parse(startsAt) + 2 * 3_600_000).toISOString(),
    courtCount: 2, maxPerCourt: 4, minPerCourt: 4, status: 'OPEN', allocatedAt: null,
    courtsReleased: 0, bookings: [], free: false, ...over,
  };
  await transaction((conn) => insertSlot(slot, conn));
  return slot;
}

function entry(playerId: string, over: Partial<BookingEntry> = {}): BookingEntry {
  return {
    playerId, bookedAt: '2026-01-02T10:00:00.000Z', status: 'CONFIRMED',
    court: null, pinned: false, withdrawnAt: null, removedBy: null, ...over,
  };
}

const outboxCount = async (template: string): Promise<number> =>
  Number((await select<{ n: number }>('SELECT COUNT(*) AS n FROM outbox WHERE template = ?', [template]))[0]!.n);

// --- tests -----------------------------------------------------------------

describe('registration and sign-in', () => {
  it('registers a new member as PENDING and refuses the same address again, whatever its case', async () => {
    expect(await call('POST', '/register', null, { name: 'Nia', email: 'Nia@Example.com' }))
      .toEqual({ status: 201, body: { status: 'PENDING' } });
    const again = await call('POST', '/register', null, { name: 'Nia 2', email: 'nia@example.com ' });
    expect(again.status).toBe(409);
    expect(await outboxCount('REGISTRATION_PENDING')).toBe(1); // one admin
  });

  it('lets exactly one of several simultaneous registrations for one address through', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      call('POST', '/register', null, { name: `Racer ${i}`, email: 'racer@example.com' })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(5);
  });

  it('auto-approves a bootstrap admin address', async () => {
    expect((await call('POST', '/register', null, { name: 'Boss', email: 'boss@example.com' })).body)
      .toEqual({ status: 'APPROVED' });
  });

  it('signs in through a magic link that works once only', async () => {
    rmSync(MAIL_DIR, { recursive: true, force: true });
    expect((await call('POST', '/auth/request-link', null, { email: 'bo@example.com' })).status).toBe(200);
    const [file] = readdirSync(MAIL_DIR).filter((f) => f.includes('MAGIC_LINK'));
    const link = /http\S+callback\?token=[\w-]+/.exec(readFileSync(`${MAIL_DIR}/${file}`, 'utf8'))![0];
    const path = link.slice(link.indexOf('/api/'));

    const first = await fetch(`${base}${path}`, { redirect: 'manual' });
    expect(first.status).toBe(302);
    const cookie = first.headers.get('set-cookie')!.split(';')[0]!;
    const me = await fetch(`${base}/api/me`, { headers: { cookie } });
    expect((await me.json()).email).toBe('bo@example.com');

    const second = await fetch(`${base}${path}`, { redirect: 'manual' });
    expect(second.headers.get('location')).toMatch(/error=expired/);
  });

  it('drops the sixth sign-in link for one address within the hour', async () => {
    rmSync(MAIL_DIR, { recursive: true, force: true });
    for (let i = 0; i < 6; i++) await call('POST', '/auth/request-link', null, { email: 'cleo@example.com' });
    expect(readdirSync(MAIL_DIR).filter((f) => f.includes('MAGIC_LINK'))).toHaveLength(5);
  });

  it('answers the same for an unknown address, so members cannot be enumerated', async () => {
    expect(await call('POST', '/auth/request-link', null, { email: 'nobody@example.com' }))
      .toEqual({ status: 200, body: { sent: true } });
  });
});

describe('booking', () => {
  it('groups eight bookings across two courts by rank, ranking each booker correctly in their own booking', async () => {
    const slot = await makeSlot();
    // Strongest last: if a newcomer's own rank were unknown during their
    // booking, Eze (14) would be treated as the weakest and land on court 2.
    for (const name of ['fay', 'gus', 'hana', 'ivo', 'bo', 'cleo', 'dev', 'eze']) {
      expect((await call('POST', `/slots/${slot.id}/book`, name)).body).toMatchObject({ status: 'CONFIRMED' });
    }
    const roster = (await call('GET', `/manage/slots/${slot.id}/roster`, 'admin')).body.roster as Array<{ name: string; court: number }>;
    const court = (n: number) => roster.filter((r) => r.court === n).map((r) => r.name).sort();
    expect(court(1)).toEqual(['bo', 'cleo', 'dev', 'eze']);
    expect(court(2)).toEqual(['fay', 'gus', 'hana', 'ivo']);

    const hana = (await call('GET', `/slots/${slot.id}`, 'hana')).body;
    expect(hana).toMatchObject({ yourStatus: 'CONFIRMED', yourCourt: 2 });
    expect(hana.roster).toBeUndefined();
    expect(hana.courtMates.map((m: { name: string }) => m.name)).toEqual(['fay', 'gus', 'ivo']);
  });

  it('never oversells a slot when everyone books at the same moment', async () => {
    const slot = await makeSlot({ courtCount: 1, maxPerCourt: 5 });
    const results = await Promise.all(Object.keys(RANKS).map((name) => call('POST', `/slots/${slot.id}/book`, name)));
    expect(results.every((r) => r.status === 201)).toBe(true);
    const stored = (await readSlot(slot.id))!;
    expect(stored.bookings.filter((b) => b.status === 'CONFIRMED')).toHaveLength(5);
    const waiting = results.filter((r) => r.body.status === 'WAITLISTED').map((r) => r.body.position).sort();
    expect(waiting).toEqual([1, 2, 3]);
  });

  it('promotes from the waiting list when a confirmed player withdraws', async () => {
    const slot = await makeSlot({ courtCount: 1, maxPerCourt: 4 });
    for (const name of ['bo', 'cleo', 'dev', 'eze', 'fay']) await call('POST', `/slots/${slot.id}/book`, name);
    expect((await call('GET', `/slots/${slot.id}`, 'fay')).body.yourStatus).toBe('WAITLISTED');

    expect((await call('DELETE', `/slots/${slot.id}/booking`, 'bo')).status).toBe(200);
    expect((await call('GET', `/slots/${slot.id}`, 'fay')).body.yourStatus).toBe('CONFIRMED');
    expect((await call('GET', `/slots/${slot.id}`, 'bo')).body.yourStatus).toBeNull();
    expect((await call('POST', `/slots/${slot.id}/book`, 'cleo')).status).toBe(409); // already booked
  });

  it('lists only my upcoming bookings on /me/bookings', async () => {
    const mine = (await call('GET', '/me/bookings', 'ivo')).body.bookings as Array<{ yourStatus: string }>;
    expect(mine.length).toBeGreaterThan(0);
    const fresh = (await call('GET', '/me/bookings', 'admin')).body.bookings;
    expect(fresh).toEqual([]);
  });

  it('keeps members out of booking until they are approved', async () => {
    await upsertPlayer(player('pending', 40, { status: 'PENDING' }));
    const slot = await makeSlot();
    expect((await call('POST', `/slots/${slot.id}/book`, 'pending')).status).toBe(403);
    expect((await call('GET', '/me', 'pending')).body.status).toBe('PENDING');
  });
});

describe('admin', () => {
  it('runs the roster controls: refuses an overfull move, folds courts on removal, adds a player back', async () => {
    const slot = await makeSlot();
    for (const name of Object.keys(RANKS)) await call('POST', `/slots/${slot.id}/book`, name);

    const move = await call('POST', `/manage/slots/${slot.id}/roster/actions`, 'admin', { kind: 'move', playerId: 'p_ivo', court: 1 });
    expect(move).toEqual({ status: 409, body: { error: 'that court would hold more players than the maximum allows' } });

    expect((await call('POST', `/manage/slots/${slot.id}/roster/actions`, 'admin', { kind: 'remove', playerId: 'p_hana' })).status).toBe(200);
    const after = (await readSlot(slot.id))!;
    expect(new Set(after.bookings.filter((b) => b.status === 'CONFIRMED').map((b) => b.court))).toEqual(new Set([1]));

    const add = await call('POST', `/manage/slots/${slot.id}/roster/actions`, 'admin', { kind: 'add', playerId: 'p_hana' });
    expect(add.body).toMatchObject({ status: 'CONFIRMED' });
    expect((await call('POST', `/manage/slots/${slot.id}/roster/actions`, 'bo', { kind: 'reallocate' })).status).toBe(403);
  });

  it('keeps all of a slot\'s courts while an admin fills it inside its last 24 hours', async () => {
    // The reported bug: a 4-court slot created for later today showed 0/20,
    // then dropped to one court (x/5) when the admin added the fourth player.
    const start = new Date(Date.now() + 6 * 3_600_000);
    start.setUTCMinutes(17, 0, 0);
    const created = await call('POST', '/manage/slots', 'admin', {
      venueId: 'venue-a', startsAt: start.toISOString(),
      endsAt: new Date(start.getTime() + 7_200_000).toISOString(), courtCount: 4, maxPerCourt: 5,
    });
    const id = created.body.slot.id as string;
    for (const name of ['bo', 'cleo', 'dev', 'eze', 'fay', 'gus']) {
      expect((await call('POST', `/manage/slots/${id}/roster/actions`, 'admin', { kind: 'add', playerId: `p_${name}` })).body)
        .toMatchObject({ status: 'CONFIRMED' });
    }
    expect((await call('GET', `/manage/slots/${id}/roster`, 'admin')).body)
      .toMatchObject({ confirmed: 6, capacity: 20, courtCount: 4, courtsReleased: 0 });
  });

  it('edits everything about a slot: more courts fill from the waiting list, and booked players hear of a move', async () => {
    const slot = await makeSlot({ courtCount: 1, maxPerCourt: 4 });
    for (const name of ['bo', 'cleo', 'dev', 'eze', 'fay', 'gus']) await call('POST', `/slots/${slot.id}/book`, name);
    expect((await call('GET', `/manage/slots/${slot.id}/roster`, 'admin')).body).toMatchObject({ confirmed: 4, capacity: 4 });

    await saveVenue({ id: 'venue-b', name: 'Hall B', defaultCourtCount: 3 });
    const startsAt = new Date(Date.parse(slot.startsAt) + 3_600_000).toISOString();
    const endsAt = new Date(Date.parse(slot.endsAt) + 5_400_000).toISOString();
    const before = await outboxCount('SLOT_UPDATED');
    const edit = await call('PATCH', `/manage/slots/${slot.id}`, 'admin', {
      venueId: 'venue-b', startsAt, endsAt, courtCount: 2, maxPerCourt: 5, minPerCourt: 3,
    });
    expect(edit.status).toBe(200);
    expect(edit.body.slot).toMatchObject({ venueId: 'venue-b', venueName: 'Hall B', startsAt, endsAt, courtCount: 2, maxPerCourt: 5, minPerCourt: 3 });

    // Capacity went from 4 to 10, so both waiting players are now confirmed.
    const roster = (await call('GET', `/manage/slots/${slot.id}/roster`, 'admin')).body;
    expect(roster).toMatchObject({ confirmed: 6, capacity: 10, waiting: 0 });
    // Everyone with a place hears about the new time and venue.
    expect(await outboxCount('SLOT_UPDATED')).toBe(before + 6);

    expect((await call('PATCH', `/manage/slots/${slot.id}`, 'admin', { endsAt: startsAt })).body)
      .toEqual({ error: 'the session must end after it starts' });
    expect((await call('PATCH', `/manage/slots/${slot.id}`, 'admin', { venueId: 'no-such-venue' })).status).toBe(404);
    expect((await call('PATCH', `/manage/slots/${slot.id}`, 'bo', { courtCount: 3 })).status).toBe(403);

    // A cancelled session keeps its record; only free/charged can change.
    await call('DELETE', `/manage/slots/${slot.id}`, 'admin');
    expect((await call('PATCH', `/manage/slots/${slot.id}`, 'admin', { courtCount: 3 })).status).toBe(400);
    expect((await call('PATCH', `/manage/slots/${slot.id}`, 'admin', { free: true })).body.slot.free).toBe(true);
  });

  it('refuses to create a slot that ends before it starts', async () => {
    const startsAt = bookableStart(0.7);
    const created = await call('POST', '/manage/slots', 'admin', { venueId: 'venue-a', startsAt, endsAt: startsAt });
    expect(created).toEqual({ status: 400, body: { error: 'the session must end after it starts' } });
  });

  it('creates, edits and cancels slots, refusing a duplicate', async () => {
    const startsAt = bookableStart(0.5);
    const endsAt = new Date(Date.parse(startsAt) + 7_200_000).toISOString();
    const created = await call('POST', '/manage/slots', 'admin', { venueId: 'venue-a', startsAt, endsAt, courtCount: 1, maxPerCourt: 6 });
    expect(created.status).toBe(201);
    expect((await call('POST', '/manage/slots', 'admin', { venueId: 'venue-a', startsAt, endsAt })).status).toBe(409);
    expect((await call('POST', '/manage/slots', 'admin', { venueId: 'nope', startsAt, endsAt })).status).toBe(404);

    const id = created.body.slot.id as string;
    expect((await call('PATCH', `/manage/slots/${id}`, 'admin', { courtCount: 2, free: true })).body.slot)
      .toMatchObject({ courtCount: 2, free: true });
    expect((await call('PATCH', `/manage/slots/${id}`, 'admin', { maxPerCourt: 2 })).status).toBe(400);

    await call('POST', `/slots/${id}/book`, 'gus');
    expect((await call('DELETE', `/manage/slots/${id}`, 'admin')).body.slot.status).toBe('CANCELLED');
    expect(await outboxCount('SLOT_CANCELLED')).toBeGreaterThanOrEqual(1);
  });

  it('refuses to delete a venue with future slots or a category with members, but deletes unused ones', async () => {
    expect((await call('DELETE', '/manage/venues/venue-a', 'admin')).status).toBe(409);
    expect((await call('DELETE', '/manage/categories/cat-a', 'admin')).status).toBe(409);
    expect((await call('DELETE', '/manage/categories/cat-b', 'admin')).status).toBe(200);
    const venue = (await call('POST', '/manage/venues', 'admin', { name: 'Spare Hall', defaultCourtCount: 3 })).body.venue;
    expect((await call('DELETE', `/manage/venues/${venue.id}`, 'admin')).status).toBe(200);
  });

  it('adds members, refuses to delete anyone with bookings, and frees a deleted address for re-registration', async () => {
    const created = await call('POST', '/manage/players', 'admin', { name: 'Ola', email: 'ola@example.com', rank: 20, categoryId: 'cat-a' });
    expect(created.body.player).toMatchObject({ status: 'APPROVED', rank: 20 });
    expect((await call('POST', '/manage/players', 'admin', { name: 'Bad', email: 'bad@example.com', rank: 20, categoryId: 'missing' })).status).toBe(400);

    expect((await call('DELETE', '/manage/players/p_bo', 'admin')).status).toBe(409);
    expect((await call('DELETE', `/manage/players/${created.body.player.id}`, 'admin')).status).toBe(200);
    expect((await call('POST', '/register', null, { name: 'Ola again', email: 'ola@example.com' })).status).toBe(201);

    const approve = await call('POST', '/manage/players/p_pending', 'admin', { action: 'approve', rank: 33, categoryId: 'cat-a' });
    expect(approve.body.player.status).toBe('APPROVED');
    expect((await getPlayer('p_pending'))!.approvedBy).toBe('p_admin');
    expect((await call('POST', '/manage/players/p_admin', 'admin', { action: 'deactivate' })).status).toBe(400);
    expect((await call('GET', '/manage/players', 'admin')).body.players[0].rank).toBe(2);
  });
});

describe('billing and history', () => {
  it('charges played sessions at the rate in force, plus items, less payments', async () => {
    const rate = await call('POST', '/manage/rates', 'admin', { from: '2026-01-01', to: null, pencePerHour: 500, note: 'Standard' });
    expect(rate.status).toBe(200);
    const overlap = await call('POST', '/manage/rates', 'admin', { from: '2026-02-01', to: '2026-03-01', pencePerHour: 600, note: '' });
    expect(overlap.status).toBe(400);

    const start = new Date(Date.now() - 3 * 86_400_000); start.setUTCHours(18, 0, 0, 0);
    await makeSlot({
      startsAt: start.toISOString(), endsAt: new Date(start.getTime() + 7_200_000).toISOString(),
      status: 'COMPLETED', bookings: [entry('p_dev', { court: 1 }), entry('p_eze', { status: 'WAITLISTED' })],
    });

    const batch = { kind: 'ITEM', playerIds: ['p_dev', 'p_eze'], batchId: 'batch_integration01', date: '2026-06-01', amountPence: 1500, label: 'T-shirt' };
    expect((await call('POST', '/manage/accounts/lines', 'admin', batch)).body.created).toHaveLength(2);
    expect((await call('POST', '/manage/accounts/lines', 'admin', batch)).body.alreadyPresent).toHaveLength(2);
    expect((await call('POST', '/manage/accounts/lines', 'admin', { kind: 'PAYMENT', playerId: 'p_dev', date: '2026-06-02', amountPence: 2000, method: 'CASH' })).status).toBe(201);

    const statement = (await call('GET', '/me/account', 'dev')).body;
    expect(statement).toMatchObject({ billingStart: '2026-01-01' });
    const accounts = (await call('GET', '/manage/accounts', 'admin')).body.accounts as Array<{ playerId: string; balancePence: number; hours: number }>;
    expect(accounts.find((a) => a.playerId === 'p_dev')).toMatchObject({ hours: 2, balancePence: 1000 + 1500 - 2000 });
    expect(accounts.find((a) => a.playerId === 'p_eze')).toMatchObject({ hours: 0, balancePence: 1500 });

    const line = (await call('GET', '/manage/accounts/p_eze', 'admin')).body.lines.find((l: { type: string }) => l.type === 'ITEM');
    expect((await call('PATCH', `/manage/accounts/p_eze/lines/${line.id}`, 'admin', { amountPence: 1200 })).body.line.amountPence).toBe(1200);
    expect((await call('DELETE', `/manage/accounts/p_eze/lines/${line.id}`, 'admin')).status).toBe(200);
    expect((await call('DELETE', `/manage/accounts/p_eze/lines/${line.id}`, 'admin')).status).toBe(404);

    const history = (await call('GET', '/me/history', 'eze')).body;
    expect(history.rows.map((r: { outcome: string }) => r.outcome)).toContain('NOT_PROMOTED');
  });
});

describe('cron tick', () => {
  it('refuses a caller without the secret', async () => {
    expect((await fetch(`${base}/api/cron/tick`, { method: 'POST' })).status).toBe(401);
  });

  it('finalises slots past their cutoff, closes finished ones, and delivers the outbox', async () => {
    // A tick delivers at most 50 emails; set aside what earlier tests queued.
    await run("UPDATE outbox SET status = 'SENT'");
    const soon = new Date(Date.now() + 2 * 3_600_000); soon.setUTCMinutes(0, 0, 0);
    const due = await makeSlot({
      startsAt: soon.toISOString(), endsAt: new Date(soon.getTime() + 7_200_000).toISOString(),
      courtCount: 1, maxPerCourt: 5,
      bookings: ['p_bo', 'p_cleo', 'p_dev', 'p_eze'].map((id) => entry(id)),
    });
    const past = new Date(Date.now() - 86_400_000);
    const finished = await makeSlot({
      startsAt: new Date(past.getTime() - 7_200_000).toISOString(), endsAt: past.toISOString(), status: 'UNDER_STRENGTH',
      bookings: [entry('p_fay')],
    });

    const res = await fetch(`${base}/api/cron/tick`, { method: 'POST', headers: { 'x-cron-secret': 'integration-cron' } });
    const result = await res.json();
    expect(result.finalised).toBeGreaterThanOrEqual(1);
    expect(result.cancelled).toBeGreaterThanOrEqual(1);
    expect(result.failed).toBe(0);

    expect((await readSlot(due.id))!.status).toBe('ALLOCATED');
    expect((await readSlot(finished.id))!.status).toBe('CANCELLED');
    // Counted for this slot alone: other tests' slots inside their cutoff are
    // settled by this same tick, and are told their courts too.
    const allocatedHere = await select<{ n: number }>(
      "SELECT COUNT(*) AS n FROM outbox WHERE template = 'SLOT_ALLOCATED' AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.startsAt')) = ?",
      [due.startsAt],
    );
    expect(Number(allocatedHere[0]!.n)).toBe(4);
    const pending = await select<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE status <> 'SENT'");
    expect(Number(pending[0]!.n)).toBe(0);

    // A second tick finds nothing left to do.
    expect(await runTick()).toMatchObject({ finalised: 0, completed: 0, cancelled: 0, sent: 0 });
  });
});

describe('booking settings', () => {
  it('are for admins, start at the long-standing defaults, and refuse what would break booking', async () => {
    // Nothing saved means the defaults; the suite's own rules come back after.
    await run("DELETE FROM app_settings WHERE name = 'booking'");
    try {
      expect((await call('GET', '/manage/settings/booking', 'bo')).status).toBe(403);
      const current = (await call('GET', '/manage/settings/booking', 'admin')).body;
      expect(current.rules).toEqual({ releaseWeekday: 5, releaseTime: '00:00', windowDays: 8, closeHours: 24 });
      expect(current.preview.nextRelease).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      expect((await call('POST', '/manage/settings/booking', 'admin', { windowDays: 3 })).status).toBe(400);
      expect((await call('POST', '/manage/settings/booking', 'admin', { releaseTime: '25:00' })).status).toBe(400);
      expect((await call('POST', '/manage/settings/booking', 'bo', { closeHours: 6 })).status).toBe(403);
    } finally {
      await saveBookingRules(TEST_RULES, 'p_admin');
    }
  });

  it('change when booking closes for every slot at once', async () => {
    // Starts in 10 hours: inside the default 24-hour cutoff, outside a 6-hour one.
    const start = new Date(Date.now() + 10 * 3_600_000);
    start.setUTCMinutes(41, 0, 0);
    const slot = await makeSlot({ startsAt: start.toISOString(), endsAt: new Date(start.getTime() + 7_200_000).toISOString() });
    expect((await call('POST', `/slots/${slot.id}/book`, 'bo')).body).toEqual({ error: 'bookings closed 24 hours before the start time' });

    try {
      const saved = await call('POST', '/manage/settings/booking', 'admin', { closeHours: 6 });
      expect(saved.body.rules.closeHours).toBe(6);
      expect((await call('POST', `/slots/${slot.id}/book`, 'bo')).body).toMatchObject({ status: 'CONFIRMED' });
      const listed = (await call('GET', '/slots', 'cleo')).body;
      expect(listed.slots.find((s: { id: string }) => s.id === slot.id).cutoffAt)
        .toBe(new Date(start.getTime() - 6 * 3_600_000).toISOString());
      expect(listed.visibleUntil).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect((await call('GET', '/slots', 'admin')).body.visibleUntil).toBeNull();
    } finally {
      await call('POST', '/manage/settings/booking', 'admin', TEST_RULES);
    }
  });
});

describe('a slot short of numbers', () => {
  const short = () => makeSlot({
    status: 'UNDER_STRENGTH', courtCount: 2,
    bookings: ['p_bo', 'p_cleo', 'p_dev'].map((id) => entry(id)),
  });

  it('plays anyway on one court with everyone on it', async () => {
    const slot = await short();
    const decided = await call('POST', `/manage/slots/${slot.id}/decide`, 'admin', { decision: 'playAnyway' });
    expect(decided.status).toBe(200);
    const roster = (await call('GET', `/manage/slots/${slot.id}/roster`, 'admin')).body;
    expect(roster.status).toBe('ALLOCATED');
    expect(roster.roster.map((r: { court: number }) => r.court)).toEqual([1, 1, 1]);
  });

  it('is cancelled, telling everyone booked', async () => {
    const slot = await short();
    const before = await outboxCount('SLOT_CANCELLED');
    expect((await call('POST', `/manage/slots/${slot.id}/decide`, 'admin', { decision: 'cancel' })).status).toBe(200);
    expect((await readSlot(slot.id))!.status).toBe('CANCELLED');
    expect(await outboxCount('SLOT_CANCELLED')).toBe(before + 3);
  });

  it('cannot be decided while it is not short of numbers', async () => {
    const slot = await makeSlot();
    expect((await call('POST', `/manage/slots/${slot.id}/decide`, 'admin', { decision: 'playAnyway' })).status).toBe(409);
  });
});

describe('the web app', () => {
  it('serves index.html for deep links and 404s unknown API routes as JSON', async () => {
    const page = await fetch(`${base}/admin/players`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<html');
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect(await call('GET', '/no-such-route', null)).toEqual({ status: 404, body: { error: 'not found' } });
  });
});

describe('membership form from another site', () => {
  async function post(path: string, init: { origin?: string; type?: string; body: string }): Promise<Response> {
    const headers: Record<string, string> = {};
    if (init.origin) headers.origin = init.origin;
    if (init.type) headers['content-type'] = init.type;
    return fetch(`${base}/api${path}`, { method: 'POST', headers, body: init.body });
  }

  it('takes JSON posts from a listed site and refuses any other site', async () => {
    const listed = await post('/membership/apply', { origin: 'https://club.test', type: 'application/json', body: '{}' });
    expect(listed.status).toBe(400); // got through to the form checks
    expect(listed.headers.get('access-control-allow-origin')).toBe('https://club.test');
    expect(listed.headers.get('access-control-allow-credentials')).toBeNull();

    const other = await post('/membership/apply', { origin: 'https://evil.test', type: 'application/json', body: '{}' });
    expect(other.status).toBe(403);
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('refuses a plain cross-site form post, which skips the CORS preflight', async () => {
    const res = await post('/membership/apply', { origin: 'https://club.test', type: 'text/plain', body: '{}' });
    expect(res.status).toBe(415);
  });

  it('does not let any site frame the form unless MEMBERSHIP_FRAME_ORIGINS says so', async () => {
    const res = await fetch(`${base}/membership`);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toBeNull();
  });
});

describe('membership registration', () => {
  const email = 'newmember@example.com';
  const json = { 'content-type': 'application/json' };

  function mail(template: string): string[] {
    return readdirSync(MAIL_DIR)
      .filter((f) => f.endsWith(`-${template}.txt`))
      .map((f) => readFileSync(`${MAIL_DIR}/${f}`, 'utf8'));
  }

  it('adds a confirmed applicant as deactivated, with every form field in member_details, and thanks them', async () => {
    rmSync(MAIL_DIR, { recursive: true, force: true });
    const { captcha } = await (await fetch(`${base}/api/membership/form`)).json() as { captcha: { question: string; token: string } };
    const answer = captcha.question.split(' + ').map(Number).reduce((a, b) => a + b, 0);
    const form = {
      applicant: {
        firstName: 'Nina', lastName: 'New', mobile: '07700 900111', homePhone: '0161 496 0000', email,
        dateOfBirth: '1995-06-15', address: '2 Low Road\nManchester', postcode: 'm2 2bb',
      },
      emergency: { firstName: 'Ned', lastName: 'New', mobile: '07700 900222', homePhone: '', email: 'ned@example.com' },
      health: {
        activityRestrictions: 'no', activityRestrictionsDetails: '', medicalConditions: 'yes',
        medicalConditionsDetails: 'Asthma', medication: 'Inhaler', allergies: 'yes', allergiesDetails: 'Peanuts',
      },
      consents: { rules: true, privacy: true, truthful: true },
      signature: 'Nina New', captchaToken: captcha.token, captchaAnswer: answer, website: '',
    };
    const applied = await fetch(`${base}/api/membership/apply`, { method: 'POST', headers: json, body: JSON.stringify(form) });
    expect(applied.status).toBe(202);

    // Nobody is registered until the address is confirmed.
    expect(await select('SELECT id FROM players WHERE email = ?', [email])).toHaveLength(0);
    const [verifyMail] = mail('MEMBERSHIP_VERIFY');
    const token = /token=([\w-]+)/.exec(verifyMail!)![1];
    const verified = await fetch(`${base}/api/membership/verify`, { method: 'POST', headers: json, body: JSON.stringify({ token }) });
    expect(await verified.json()).toEqual({ status: 'verified' });

    const [player] = await select<{ id: string; status: string; player_rank: number | null }>(
      'SELECT id, status, player_rank FROM players WHERE email = ?', [email],
    );
    expect(player).toMatchObject({ status: 'DEACTIVATED', player_rank: null });
    const [details] = await select<Record<string, unknown>>('SELECT * FROM member_details WHERE player_id = ?', [player!.id]);
    expect(details).toMatchObject({
      first_name: 'Nina', last_name: 'New', home_phone: '0161 496 0000', date_of_birth: '1995-06-15',
      postcode: 'M2 2BB', emergency_email: 'ned@example.com', emergency_home_phone: null,
      activity_restrictions: 0, activity_restrictions_details: null, medical_conditions: 1,
      medical_conditions_details: 'Asthma', medication: 'Inhaler', allergies: 1, allergies_details: 'Peanuts',
      consent_rules: 1, consent_privacy: 1, consent_truthful: 1, signature: 'Nina New',
    });
    // The pending form is gone once its details are stored.
    expect(await select('SELECT id FROM membership_applications WHERE email = ?', [email])).toHaveLength(0);

    // The applicant is thanked from the template, with no way to sign in.
    const [thanks] = mail('MEMBERSHIP_THANKS');
    expect(thanks).toContain('Thank you for registering');
    expect(thanks).not.toMatch(/sign-in|auth\/callback/);
    // A deactivated member is never sent a sign-in link.
    rmSync(MAIL_DIR, { recursive: true, force: true });
    await fetch(`${base}/api/auth/request-link`, { method: 'POST', headers: json, body: JSON.stringify({ email }) });
    expect(existsSync(MAIL_DIR) ? readdirSync(MAIL_DIR).filter((f) => f.includes('MAGIC_LINK')) : []).toHaveLength(0);

    // The admin view reads the stored columns back.
    const view = await call('GET', `/manage/players/${player!.id}/membership`, 'admin');
    expect(view.status).toBe(200);
    expect(view.body.form.applicant).toMatchObject({ email, dateOfBirth: '1995-06-15', postcode: 'M2 2BB' });
    expect(view.body.form.health).toMatchObject({ medicalConditions: 'yes', allergiesDetails: 'Peanuts' });
  });
});
