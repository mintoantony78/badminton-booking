import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { requireAdmin } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import { ConflictExhausted, containers } from '../infra/cosmos.js';
import { applyRosterAction, type RequestedAction } from '../domain/booking.js';
import { bookSlot, mutateSlot, removeFromSlot } from '../services/slotService.js';
import { cancelSlotById } from './admin-slots.js';
import type { PlayerDoc } from '../domain/types.js';

const KINDS = ['move', 'swap', 'promote', 'demote', 'unpin', 'clearPins', 'reallocate', 'remove', 'add'] as const;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * The body is only checked against `kind` before this runs. Without this, a
 * `move` sent with no `court` would sail through as `court: undefined` — both
 * of applyRosterAction's range checks (`undefined < 1`, `undefined > courtCount`)
 * evaluate to false, so the missing field would silently reach the domain layer
 * and land in a field typed `number | null`.
 */
function shapeError(body: Record<string, unknown>): string | null {
  switch (body.kind) {
    case 'move':
      if (!isNonEmptyString(body.playerId)) return 'playerId is required';
      if (!isFiniteNumber(body.court)) return 'court is required and must be a number';
      return null;
    case 'swap':
      if (!isNonEmptyString(body.playerA) || !isNonEmptyString(body.playerB)) {
        return 'playerA and playerB are required';
      }
      return null;
    case 'promote':
      if (!isNonEmptyString(body.playerId)) return 'playerId is required';
      if (body.court !== undefined && !isFiniteNumber(body.court)) return 'court must be a number';
      return null;
    case 'demote':
    case 'unpin':
    case 'remove':
    case 'add':
      if (!isNonEmptyString(body.playerId)) return 'playerId is required';
      return null;
    case 'clearPins':
    case 'reallocate':
      return null;
    default:
      return 'unknown action';
  }
}

export async function rosterAction(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const slotId = req.params.id ?? '';
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.kind !== 'string' || !KINDS.includes(body.kind as (typeof KINDS)[number])) {
    return problem(400, `kind must be one of: ${KINDS.join(', ')}`);
  }
  const invalid = shapeError(body);
  if (invalid) return problem(400, invalid);

  const action = body as unknown as RequestedAction;

  try {
    if (action.kind === 'remove') {
      const { playerId } = action;
      const { resource: target } = await containers.players.item(playerId, playerId).read<PlayerDoc>();
      if (!target) return problem(404, 'player not found');
      const result = await removeFromSlot(slotId, target, who.id, new Date());
      return 'error' in result ? problem(409, result.error) : json(200, result);
    }

    if (action.kind === 'add') {
      // Handled here rather than in applyRosterAction for the same reason as
      // `remove`: the booking email needs the target's address.
      const { playerId } = action;
      const { resource: target } = await containers.players.item(playerId, playerId).read<PlayerDoc>();
      if (!target) return problem(404, 'player not found');
      // Spec section 6.1: only APPROVED players may book, and an admin placing
      // someone is still a booking.
      if (target.status !== 'APPROVED') return problem(409, 'only approved members can be added to a slot');
      const result = await bookSlot(slotId, target, new Date(), { byAdmin: true });
      return 'error' in result ? problem(409, result.error) : json(200, result);
    }

    // One `now` shared between the validation inside applyRosterAction and the
    // reconcile that follows it in mutateSlot — not two separate `new Date()`
    // calls a few milliseconds apart — so willAllocate's cutoff check agrees
    // with reconcile's own.
    const now = new Date();
    const result = await mutateSlot(
      slotId,
      (slot) => applyRosterAction(slot, action, now),
      { forceAllocate: action.kind === 'reallocate' },
      now,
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

  try {
    if (body.decision === 'cancel') {
      const cancelled = await cancelSlotById(
        req.params.id ?? '',
        'Too few players signed up for this session.',
      );
      return 'error' in cancelled ? problem(404, cancelled.error) : json(200, cancelled);
    }

    // `ignoreMinimum` is the ONE remaining door to a permanent, pre-cutoff court
    // release (booking.ts's releasesArePermanent), so it may only be opened by
    // the decision it was built for: spec section 6.2's "too few players signed
    // up — play anyway?", which only exists on an UNDER_STRENGTH slot. Un-gated,
    // one POST on a full ALLOCATED slot weeks early collapses it to a single
    // court, drops capacity below the confirmed count permanently and emails the
    // admins to cancel courts the club still needs (review C2, reproduction B).
    //
    // Checked inside the transition, not before mutateSlot: that is the slot as
    // freshly read under the If-Match that will write it back, so the status
    // cannot change between the check and the release.
    const result = await mutateSlot(
      req.params.id ?? '',
      (slot) => (slot.status === 'UNDER_STRENGTH'
        ? { slot }
        : { error: `this slot is ${slot.status}, not UNDER_STRENGTH — there is no "play anyway" decision to make` }),
      { ignoreMinimum: true, forceAllocate: true },
    );
    return 'error' in result ? problem(409, result.error) : json(200, { slot: result.slot });
  } catch (error) {
    if (error instanceof ConflictExhausted) return problem(409, error.message);
    throw error;
  }
}

app.http('rosterAction', { methods: ['POST'], route: 'manage/slots/{id}/roster/actions', authLevel: 'anonymous', handler: rosterAction });
app.http('decideSlot', { methods: ['POST'], route: 'manage/slots/{id}/decide', authLevel: 'anonymous', handler: decideSlot });
