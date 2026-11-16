import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { containers } from '../infra/cosmos.js';
import { requireAdmin } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import { queueEmail } from '../infra/email.js';
import { registerPlayer } from '../services/playerService.js';
import { hasAccountLines } from '../services/billingService.js';
import type { CategoryDoc, EmailIndexDoc, PlayerDoc } from '../domain/types.js';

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
    : { query: 'SELECT * FROM c' };

  const { resources } = await containers.players.items.query<PlayerDoc>(query).fetchAll();

  // Sort in application code to ensure ranked players appear before unranked.
  // Cosmos ORDER BY c.rank ASC places null before numbers, which would show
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
 * The address is claimed through `registerPlayer` — the same path
 * self-registration takes — because that is where the emailIndex claim
 * protocol lives, and a second implementation of it is a second way for two
 * people to end up on one address. The player is then approved in the same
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

  await containers.players.item(player.id, player.id).replace(player);

  const { resource: category } = await containers.categories
    .item(player.categoryId!, player.categoryId!).read<CategoryDoc>();
  await queueEmail(player.email, 'REGISTRATION_APPROVED', {
    rank: player.rank, category: category?.name ?? 'unassigned',
  });

  return json(201, { player });
}

/** Every slot — past or future — on which this player holds any booking entry. */
async function bookingCount(playerId: string): Promise<number> {
  const { resources } = await containers.slots.items.query<{ id: string }>({
    query: 'SELECT c.id FROM c WHERE EXISTS(SELECT VALUE b FROM b IN c.bookings WHERE b.playerId = @id)',
    parameters: [{ name: '@id', value: playerId }],
  }).fetchAll();
  return resources.length;
}

/**
 * Delete a member outright — the document and their claim on the address, so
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
  const { resource: target } = await containers.players.item(id, id).read<PlayerDoc>();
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

  // The player first: if the index delete then fails, what is left is a
  // stranded index row, which the registration path already takes over once
  // the claim goes stale — the reverse order would leave a member who cannot
  // sign in and no obvious sign of why.
  await containers.players.item(id, id).delete();
  try {
    const key = target.email.trim().toLowerCase();
    const { resource: index } = await containers.emailIndex.item(key, key).read<EmailIndexDoc>();
    if (index?.playerId === target.id) await containers.emailIndex.item(key, key).delete();
  } catch {
    // Best effort, for the reason above.
  }

  return json(200, { deleted: target.id });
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
      // Email is deliberately not editable: the address is a claimed row in
      // emailIndex, and moving it is a two-document transaction with its own
      // race — a member who needs a new address registers with it.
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

app.http('listPlayers', { methods: ['GET'], route: 'manage/players', authLevel: 'anonymous', handler: listPlayers });
app.http('createPlayer', { methods: ['POST'], route: 'manage/players', authLevel: 'anonymous', handler: createPlayer });
app.http('deletePlayer', { methods: ['DELETE'], route: 'manage/players/{id}', authLevel: 'anonymous', handler: deletePlayer });
app.http('updatePlayer', { methods: ['POST'], route: 'manage/players/{id}', authLevel: 'anonymous', handler: updatePlayer });
