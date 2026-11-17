import { ConflictExhausted, isDuplicateKey, transaction } from '../infra/db.js';
import { insertSlot, readSlot, writeSlot } from '../infra/slots.js';
import { getVenue } from '../infra/taxonomy.js';
import { requireAdmin } from '../infra/auth.js';
import { json, problem, route, type HttpRequest, type HttpResponseInit } from '../infra/http.js';
import { queueEmail } from '../infra/email.js';
import { capacityOf, validateSlotConfig } from '../domain/rules.js';
import { confirmedOf, isLive } from '../domain/booking.js';
import { loadPlayers, mutateSlot } from '../services/slotService.js';
import { applySlotEdit, movedSession, type SlotChanges } from '../domain/slotEdit.js';
import { slotDetailFor } from './slots.js';
import { loadBookingRules } from '../infra/settings.js';
import type { SlotDoc } from '../domain/types.js';

const DEFAULT_MAX_PER_COURT = 5;
const DEFAULT_MIN_PER_COURT = 4;

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Returns null for anything `new Date(...)` cannot parse, so callers can 400 instead of 500. */
function parseDate(value: string): Date | null {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export async function createSlot(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const body = (await req.json().catch(() => null)) as {
    venueId?: string; startsAt?: string; endsAt?: string;
    courtCount?: number; maxPerCourt?: number; minPerCourt?: number; free?: unknown;
  } | null;
  if (!body?.venueId || !body.startsAt || !body.endsAt) {
    return problem(400, 'venueId, startsAt and endsAt are required');
  }
  if (body.free !== undefined && typeof body.free !== 'boolean') return problem(400, 'free must be true or false');

  const startsAtDate = parseDate(body.startsAt);
  if (!startsAtDate) return problem(400, 'startsAt is not a valid date');
  const endsAtDate = parseDate(body.endsAt);
  if (!endsAtDate) return problem(400, 'endsAt is not a valid date');
  if (endsAtDate <= startsAtDate) return problem(400, 'the session must end after it starts');

  const venue = await getVenue(body.venueId);
  if (!venue) return problem(404, 'venue not found');

  const config = {
    courtCount: body.courtCount ?? venue.defaultCourtCount,
    maxPerCourt: body.maxPerCourt ?? DEFAULT_MAX_PER_COURT,
    minPerCourt: body.minPerCourt ?? DEFAULT_MIN_PER_COURT,
  };
  const errors = validateSlotConfig(config);
  if (errors.length > 0) return problem(400, errors.join('; '));

  const slot: SlotDoc = {
    // Derived from the parsed instant, not the raw request string: two ISO
    // strings naming the same instant with different offsets must collide (so
    // the 409 duplicate guard below actually catches them), and an arbitrary
    // request string must never leak path-unsafe characters into a slot id.
    id: `slot_${startsAtDate.toISOString().replace(/[:.]/g, '')}_${slugify(venue.name)}`,
    venueId: venue.id,
    venueName: venue.name,
    startsAt: startsAtDate.toISOString(),
    endsAt: endsAtDate.toISOString(),
    ...config,
    status: 'OPEN',
    allocatedAt: null,
    courtsReleased: 0,
    bookings: [],
    free: body.free === true,
  };

  try {
    await transaction((conn) => insertSlot(slot, conn));
  } catch (error) {
    if (isDuplicateKey(error)) return problem(409, 'a slot already exists at that venue and time');
    throw error;
  }
  return json(201, { slot });
}

export async function editSlot(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const body = (await req.json().catch(() => null)) as {
    venueId?: unknown; courtCount?: unknown; maxPerCourt?: unknown; minPerCourt?: unknown;
    startsAt?: unknown; endsAt?: unknown; free?: unknown;
  } | null;
  if (!body || typeof body !== 'object') return problem(400, 'nothing to change');
  if (body.free !== undefined && typeof body.free !== 'boolean') return problem(400, 'free must be true or false');
  for (const key of ['courtCount', 'maxPerCourt', 'minPerCourt'] as const) {
    if (body[key] !== undefined && typeof body[key] !== 'number') return problem(400, `${key} must be a number`);
  }

  const changes: SlotChanges = {};
  for (const key of ['startsAt', 'endsAt'] as const) {
    if (body[key] === undefined) continue;
    const parsed = typeof body[key] === 'string' ? parseDate(body[key]) : null;
    if (!parsed) return problem(400, `${key} is not a valid date`);
    changes[key] = parsed.toISOString();
  }
  if (body.venueId !== undefined) {
    const venue = typeof body.venueId === 'string' ? await getVenue(body.venueId) : null;
    if (!venue) return problem(404, 'venue not found');
    changes.venueId = venue.id;
    changes.venueName = venue.name;
  }
  if (body.courtCount !== undefined) changes.courtCount = body.courtCount as number;
  if (body.maxPerCourt !== undefined) changes.maxPerCourt = body.maxPerCourt as number;
  if (body.minPerCourt !== undefined) changes.minPerCourt = body.minPerCourt as number;
  if (body.free !== undefined) changes.free = body.free;

  try {
    // Through mutateSlot, like a booking: the row is locked while the edit is
    // applied, and the slot is reconciled afterwards — more courts or seats
    // fill from the waiting list, and the courts are re-grouped.
    let before: SlotDoc | null = null;
    const now = new Date();
    const result = await mutateSlot(req.params.id ?? '', (slot, _rankOf, _at, rules) => {
      before = slot;
      return applySlotEdit(slot, changes, now, rules);
    }, {}, now);
    if ('error' in result) {
      return result.error === 'slot not found' ? problem(404, result.error) : problem(400, result.error);
    }

    // Everyone with a place — confirmed or waiting — is told when and where
    // the session has moved to. Courts are not mentioned: before the cutoff
    // they are provisional, and after it reconcile's own emails cover them.
    const after = result.slot;
    if (before !== null && movedSession(before, after)) {
      const was = before as SlotDoc;
      const players = await loadPlayers(after.bookings.filter(isLive).map((b) => b.playerId));
      for (const booking of after.bookings) {
        if (!isLive(booking)) continue;
        const player = players.get(booking.playerId);
        if (!player) continue;
        await queueEmail(player.email, 'SLOT_UPDATED', {
          venueName: after.venueName, startsAt: after.startsAt, endsAt: after.endsAt,
          previousVenueName: was.venueName, previousStartsAt: was.startsAt,
        });
      }
    }

    // An edit never evicts anyone; it can leave the roster above capacity, which
    // simply stops further bookings until withdrawals bring it back down.
    return json(200, {
      slot: after,
      overCapacity: Math.max(0, confirmedOf(after).length - capacityOf(after)),
    });
  } catch (error) {
    if (error instanceof ConflictExhausted) return problem(409, error.message);
    throw error;
  }
}

/**
 * Shared by the cancel route and the UNDER_STRENGTH decision endpoint. Locks
 * the slot like every other slot mutation; a persistent deadlock throws
 * ConflictExhausted, which both callers below catch and map to 409.
 */
export async function cancelSlotById(
  slotId: string,
  reason: string,
): Promise<{ slot: SlotDoc } | { error: string }> {
  return transaction(async (conn) => {
    const doc = await readSlot(slotId, conn, true);
    if (!doc) return { error: 'slot not found' };

    const cancelled: SlotDoc = { ...doc, status: 'CANCELLED' };
    await writeSlot(cancelled, conn);

    const players = await loadPlayers(cancelled.bookings.map((b) => b.playerId), conn);
    for (const booking of cancelled.bookings) {
      if (!isLive(booking)) continue;
      const player = players.get(booking.playerId);
      if (player) {
        await queueEmail(player.email, 'SLOT_CANCELLED', {
          venueName: cancelled.venueName, startsAt: cancelled.startsAt, reason,
        }, conn);
      }
    }
    return { slot: cancelled };
  });
}

export async function cancelSlot(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  try {
    const result = await cancelSlotById(req.params.id ?? '', 'Cancelled by the club admin.');
    return 'error' in result ? problem(404, result.error) : json(200, result);
  } catch (error) {
    if (error instanceof ConflictExhausted) return problem(409, error.message);
    throw error;
  }
}

export async function getRoster(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const slot = await readSlot(req.params.id ?? '');
  if (!slot) return problem(404, 'slot not found');

  const players = await loadPlayers(slot.bookings.map((b) => b.playerId));
  // requireAdmin already vetted isAdmin && status === 'APPROVED', but this is
  // computed here rather than passed as a literal `true` so each caller of
  // slotDetailFor derives includeRoster from its own guard result (I1) — no
  // ambient authority read out of slotDetailFor itself.
  return json(200, slotDetailFor(slot, who, players, who.isAdmin && who.status === 'APPROVED', await loadBookingRules()));
}

route('POST', 'manage/slots', createSlot);
route('PATCH', 'manage/slots/:id', editSlot);
route('DELETE', 'manage/slots/:id', cancelSlot);
route('GET', 'manage/slots/:id/roster', getRoster);
