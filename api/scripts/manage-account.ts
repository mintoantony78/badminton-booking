/**
 * Create or update a player account directly in Cosmos DB, bypassing the
 * HTTP API (no admin session or email round-trip needed) — for ops use
 * against a deployed environment via the manage-account skill.
 *
 * Usage:
 *   tsx scripts/manage-account.ts --email <email> --name <name> --role admin|player \
 *     [--rank N] [--category <name>] [--phone <phone>] [--status APPROVED|PENDING|REJECTED|DEACTIVATED]
 *
 * If the email already has an account, existing fields are kept except
 * whatever flags are passed — so `--role admin` alone promotes an existing
 * player without needing to restate their rank/category.
 */
import { randomUUID } from 'node:crypto';
import { containers } from '../src/infra/cosmos.js';
import type { PlayerDoc, CategoryDoc, EmailIndexDoc, PlayerStatus } from '../src/domain/types.js';

const STATUSES: PlayerStatus[] = ['PENDING', 'APPROVED', 'REJECTED', 'DEACTIVATED'];

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg?.startsWith('--')) {
      out[arg.slice(2)] = argv[i + 1] ?? '';
      i++;
    }
  }
  return out;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const opts = parseArgs(process.argv.slice(2));
const email = opts.email?.trim().toLowerCase();
if (!email || !email.includes('@')) fail('--email <email> is required');
if (opts.role !== undefined && opts.role !== 'admin' && opts.role !== 'player') {
  fail('--role must be "admin" or "player"');
}
if (opts.status !== undefined && !STATUSES.includes(opts.status as PlayerStatus)) {
  fail(`--status must be one of ${STATUSES.join(', ')}`);
}

let categoryId: string | undefined;
if (opts.category !== undefined) {
  const { resources } = await containers.categories.items.query<CategoryDoc>({
    query: 'SELECT * FROM c WHERE LOWER(c.name) = @n',
    parameters: [{ name: '@n', value: opts.category.toLowerCase() }],
  }).fetchAll();
  const match = resources[0];
  if (!match) fail(`no category named "${opts.category}"`);
  categoryId = match.id;
}

const rank = opts.rank !== undefined ? Number(opts.rank) : undefined;
if (rank !== undefined && (!Number.isInteger(rank) || rank < 1)) {
  fail('--rank must be a whole number of 1 or more');
}

const { resource: index } = await containers.emailIndex.item(email, email).read<EmailIndexDoc>();
const existing = index
  ? (await containers.players.item(index.playerId, index.playerId).read<PlayerDoc>()).resource ?? null
  : null;

if (existing) {
  const updated: PlayerDoc = {
    ...existing,
    ...(opts.name ? { name: opts.name.trim() } : {}),
    ...(opts.phone ? { phone: opts.phone.trim() } : {}),
    ...(rank !== undefined ? { rank } : {}),
    ...(categoryId !== undefined ? { categoryId } : {}),
    ...(opts.role !== undefined ? { isAdmin: opts.role === 'admin' } : {}),
    ...(opts.status !== undefined ? { status: opts.status as PlayerStatus } : {}),
  };
  await containers.players.item(updated.id, updated.id).replace(updated);
  console.log(
    `updated: ${updated.email} (role=${updated.isAdmin ? 'admin' : 'player'}, `
    + `status=${updated.status}, rank=${updated.rank}, categoryId=${updated.categoryId})`,
  );
} else {
  if (!opts.name) fail('--name is required when creating a new account');
  const role = opts.role ?? 'player';
  if (role === 'player' && (rank === undefined || categoryId === undefined)) {
    fail('--rank and --category are required when creating a new player account');
  }

  const playerId = `p_${randomUUID()}`;
  const now = new Date().toISOString();
  const player: PlayerDoc = {
    id: playerId,
    email,
    name: opts.name.trim(),
    ...(opts.phone ? { phone: opts.phone.trim() } : {}),
    rank: rank ?? null,
    categoryId: categoryId ?? null,
    status: (opts.status as PlayerStatus) ?? 'APPROVED',
    isAdmin: role === 'admin',
    createdAt: now,
    approvedAt: now,
    approvedBy: 'manage-account-script',
  };

  await containers.emailIndex.items.create<EmailIndexDoc>({ id: email, email, playerId, claimedAt: now });
  await containers.players.items.create(player);
  console.log(
    `created: ${player.email} (role=${role}, status=${player.status}, `
    + `rank=${player.rank}, categoryId=${player.categoryId})`,
  );
}
