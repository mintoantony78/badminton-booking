import { select } from '../infra/db.js';
import { deletePlayerRow, getPlayer, listPlayers as findPlayers, savePlayer } from '../infra/players.js';
import { getCategory } from '../infra/taxonomy.js';
import { requireAdmin } from '../infra/auth.js';
import { json, problem, route, type HttpRequest, type HttpResponseInit } from '../infra/http.js';
import { queueEmail } from '../infra/email.js';
import { registerPlayer } from '../services/playerService.js';
import { hasAccountLines } from '../services/billingService.js';
import type { PlayerDoc } from '../domain/types.js';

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
  const resources = await findPlayers(status ?? undefined);

  // Sort in application code to ensure ranked players appear before unranked.
  // ORDER BY rank ASC places null before numbers, which would show
  // pending/rejected players first. Group ranked (rank ASC) then unranked.
  if (!status) {
    resources.sort((a, b) => {
      if (a.rank === null && b.rank === null) return 0;
      if (a.rank === null) return 1; // unranked after ranked
      if (b.rank === null) return -1;
      return a.rank - b.rank;
    });
  }

  return json(200, { players: resources });
}

/**
 * Add a member the admin already knows about, rather than waiting for them to
 * register and then approving them.
 *
 * The player is created through `registerPlayer` — the same path
 * self-registration takes — so a duplicate address is refused in exactly one
 * place. The player is then approved in the same
 * request, so they arrive ranked, in a category, and able to book.
 */
export async function createPlayer(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const body = (await req.json().catch(() => null)) as {
    name?: string; email?: string; phone?: string;
    rank?: number; categoryId?: string; isAdmin?: boolean;
  } | null;

  if (!body?.name?.trim()) return problem(400, 'name is required');
  if (!body.email?.includes('@')) return problem(400, 'a valid email address is required');

  // Validated before the address is claimed: a rejected rank after the claim
  // would leave a PENDING player behind for a request that answered 400.
  const rank = Number(body.rank);
  if (!Number.isInteger(rank) || rank < 1) {
    return problem(400, 'rank must be a whole number of 1 or more');
  }
  if (!body.categoryId) return problem(400, 'a category is required');

  const created = await registerPlayer({
    name: body.name,
    email: body.email,
    ...(body.phone ? { phone: body.phone } : {}),
    notify: false,
  });
  if ('error' in created) return problem(409, created.error);

  const approved = approvePlayer(created.player, who.id, rank, body.categoryId);
  if ('error' in approved) return problem(400, approved.error);
  const player: PlayerDoc = { ...approved, isAdmin: body.isAdmin === true };

  await savePlayer(player);

  const category = await getCategory(player.categoryId!);
  await queueEmail(player.email, 'REGISTRATION_APPROVED', {
    rank: player.rank, category: category?.name ?? 'unassigned',
  });

  return json(201, { player });
}

/** Every slot — past or future — on which this player holds any booking entry. */
async function bookingCount(playerId: string): Promise<number> {
  const [row] = await select<{ slots: number }>(
    'SELECT COUNT(DISTINCT slot_id) AS slots FROM bookings WHERE player_id = ?', [playerId],
  );
  return Number(row?.slots ?? 0);
}

/**
 * Delete a member outright — the row, and with it their claim on the address, so
 * it can be registered again.
 *
 * Refused for anyone who has ever booked, the same way a venue with future
 * slots and a category with players are refused: their name is what makes the
 * club's history readable, and deleting them would leave those rows showing a
 * raw id for ever. The same goes for anyone with a charge or payment on their
 * account. Deactivation is the answer for someone with a record; this
 * is for the duplicate account and the address typed wrong.
 */
export async function deletePlayer(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const id = req.params.id ?? '';
  const target = await getPlayer(id);
  if (!target) return problem(404, 'player not found');

  if (target.id === who.id) {
    return problem(400, 'you cannot delete your own account — ask another admin to do it');
  }

  const slots = await bookingCount(target.id);
  if (slots > 0) {
    return problem(409,
      `this player has bookings on ${slots} slot${slots === 1 ? '' : 's'} and deleting them would `
      + 'erase their name from the club history — deactivate them instead');
  }

  // A registration fee can land on someone who never booked, so bookings alone
  // cannot tell whether deleting a member would erase money owed or paid.
  if (await hasAccountLines(target.id)) {
    return problem(409,
      'this player has charges or payments on their account and deleting them would lose that record '
      + '— deactivate them instead');
  }

  // The address lives on the player row, so deleting it frees the address too.
  await deletePlayerRow(id);

  return json(200, { deleted: target.id });
}

export async function updatePlayer(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const who = auth.player;

  const id = req.params.id ?? '';
  const target = await getPlayer(id);
  if (!target) return problem(404, 'player not found');

  const body = (await req.json().catch(() => null)) as {
    action?: 'approve' | 'reject' | 'deactivate' | 'edit';
    name?: string; phone?: string; rank?: number; categoryId?: string; isAdmin?: boolean;
  } | null;
  if (!body?.action) return problem(400, 'action is required');

  // Refuse any self-targeted action that would remove the caller's access to admin routes.
  // This covers: reject (sets status !== APPROVED), deactivate (sets status !== APPROVED),
  // and edit with isAdmin: false (removes admin flag). Everything else self-targeted is allowed.
  if (target.id === who.id) {
    const wouldLockOut = body.action === 'reject' || body.action === 'deactivate' ||
      (body.action === 'edit' && body.isAdmin === false);
    if (wouldLockOut) {
      return problem(400, 'you cannot remove your own admin access — ask another admin to do it');
    }
  }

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
      if (body.name !== undefined && !body.name.trim()) {
        return problem(400, 'name is required');
      }
      // Email is deliberately not editable: it is the member's sign-in
      // identity — a member who needs a new address registers with it.
      updated = {
        ...target,
        ...(body.name !== undefined ? { name: body.name.trim() } : {}),
        ...(body.phone !== undefined ? { phone: body.phone.trim() } : {}),
        ...(body.rank !== undefined ? { rank: body.rank } : {}),
        ...(body.categoryId !== undefined ? { categoryId: body.categoryId } : {}),
        ...(body.isAdmin !== undefined ? { isAdmin: body.isAdmin } : {}),
      };
      break;
    }
  }

  await savePlayer(updated);

  if (body.action === 'approve') {
    const category = await getCategory(updated.categoryId!);
    await queueEmail(updated.email, 'REGISTRATION_APPROVED', {
      rank: updated.rank, category: category?.name ?? 'unassigned',
    });
  }
  if (body.action === 'reject') {
    await queueEmail(updated.email, 'REGISTRATION_REJECTED', {});
  }

  return json(200, { player: updated });
}

route('GET', 'manage/players', listPlayers);
route('POST', 'manage/players', createPlayer);
route('DELETE', 'manage/players/:id', deletePlayer);
route('POST', 'manage/players/:id', updatePlayer);
