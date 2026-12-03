import { createHash, randomBytes } from 'node:crypto';
import { fromSqlTime, isDuplicateKey, run, select, toSqlTime, transaction } from '../infra/db.js';
import { queueEmail, sendNow } from '../infra/email.js';
import { adminEmails, getPlayerByEmail, insertPlayer } from '../infra/players.js';
import type { PlayerDoc } from '../domain/types.js';

export { adminEmails };

const TOKEN_TTL_SECONDS = 900;
const RATE_LIMIT_PER_HOUR = 5;
const HOUR_MS = 3_600_000;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const normalise = (email: string): string => email.trim().toLowerCase();

export function bootstrapAdmins(): string[] {
  return (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => normalise(e))
    .filter((e) => e.length > 0);
}

export async function findPlayerByEmail(email: string): Promise<PlayerDoc | null> {
  return getPlayerByEmail(normalise(email));
}

const ALREADY_REGISTERED = { error: 'that email address is already registered' } as const;

/**
 * Create a player. Two simultaneous registrations for one address have
 * exactly one winner: `players.email` is UNIQUE, so the loser's INSERT fails
 * with a duplicate key and nothing else has been written for it.
 */
export async function registerPlayer(input: {
  name: string;
  email: string;
  phone?: string;
  /**
   * Whether to send the "we have your registration" pair of emails. An admin
   * adding a member themselves passes false: nobody needs telling that a
   * registration is waiting for an admin when the admin just made it, and the
   * member gets the approval email instead — one message, not three.
   */
  notify?: boolean;
}): Promise<{ player: PlayerDoc } | { error: string }> {
  const email = normalise(input.email);
  const isBootstrapAdmin = bootstrapAdmins().includes(email);
  const now = new Date().toISOString();
  const player: PlayerDoc = {
    id: `p_${crypto.randomUUID()}`,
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
    await insertPlayer(player);
  } catch (error) {
    if (isDuplicateKey(error)) return ALREADY_REGISTERED;
    throw error;
  }

  if (input.notify !== false) {
    await queueEmail(email, 'REGISTRATION_RECEIVED', { name: player.name });
    if (!isBootstrapAdmin) {
      for (const admin of await adminEmails()) {
        await queueEmail(admin, 'REGISTRATION_PENDING', { name: player.name });
      }
    }
  }

  return { player };
}

/** Count this request against the address's hourly bucket, atomically. */
function rateLimited(email: string): Promise<boolean> {
  return overHourlyLimit('rl', email, RATE_LIMIT_PER_HOUR);
}

/**
 * Count one hit against `key`'s bucket for the current hour, atomically, and
 * say whether it is now over `perHour`. `scope` keeps unrelated limits apart;
 * the key is hashed, so neither addresses nor IPs are stored in the clear.
 */
export async function overHourlyLimit(scope: string, key: string, perHour: number): Promise<boolean> {
  const hour = Math.floor(Date.now() / HOUR_MS);
  const bucket = `${scope}_${sha256(key)}_${hour}`;
  return transaction(async (conn) => {
    await run(
      'INSERT INTO login_rate_limits (bucket, hits, expires_at) VALUES (?, 1, ?) ON DUPLICATE KEY UPDATE hits = hits + 1',
      [bucket, toSqlTime(new Date((hour + 1) * HOUR_MS).toISOString())],
      conn,
    );
    const [row] = await select<{ hits: number }>('SELECT hits FROM login_rate_limits WHERE bucket = ?', [bucket], conn);
    return (row?.hits ?? 0) > perHour;
  });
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
  await run(
    'INSERT INTO auth_tokens (id, player_id, expires_at) VALUES (?, ?, ?)',
    [sha256(raw), player.id, toSqlTime(new Date(Date.now() + TOKEN_TTL_SECONDS * 1000).toISOString())],
  );

  const payload = { url: `${baseUrl}/api/auth/callback?token=${raw}` };
  try {
    // Fast path: the player is waiting, so try to get the link to them in seconds.
    await sendNow(player.email, 'MAGIC_LINK', payload);
  } catch (error) {
    // A mail outage must not surface as an exception here — requestLink always
    // returns 200 regardless of membership, and a known address throwing while an
    // unknown one doesn't would make that observable. Fall back to the outbox so
    // the scheduled tick retries delivery; the token's 15-minute expiry still
    // applies, so a late link may have expired, which is acceptable.
    //
    // But it must reach the server log: the visitor is told nothing, so this
    // line is the only place a misconfigured mail server shows up at all.
    console.error(`sign-in link to ${player.email} could not be sent now; queued for retry:`, error);
    await queueEmail(player.email, 'MAGIC_LINK', payload);
  }
}

/**
 * Exchange a raw token for a player id, consuming it so it cannot be reused.
 * The DELETE's row count is what makes it single-use: of two requests racing
 * with the same token, only one deletes the row.
 */
export async function consumeMagicLink(raw: string): Promise<string | null> {
  const id = sha256(raw);
  const [row] = await select<{ player_id: string; expires_at: string }>(
    'SELECT player_id, expires_at FROM auth_tokens WHERE id = ?', [id],
  );
  if (!row) return null;
  const deleted = await run('DELETE FROM auth_tokens WHERE id = ?', [id]);
  if (deleted !== 1) return null;
  if (Date.parse(fromSqlTime(row.expires_at)) <= Date.now()) return null;
  return row.player_id;
}

/** Drop expired sign-in tokens and rate-limit buckets; run by the cron tick. */
export async function sweepExpiredAuth(now: Date = new Date()): Promise<void> {
  const cutoff = toSqlTime(now.toISOString());
  await run('DELETE FROM auth_tokens WHERE expires_at <= ?', [cutoff]);
  await run('DELETE FROM login_rate_limits WHERE expires_at <= ?', [cutoff]);
  await run('DELETE FROM used_captchas WHERE expires_at <= ?', [cutoff]);
  // Forms whose emailed link was never clicked: nobody is coming back for
  // them, and they hold health details that must not be kept for nothing.
  await run("DELETE FROM membership_applications WHERE status = 'UNVERIFIED' AND token_expires_at <= ?", [cutoff]);
}
