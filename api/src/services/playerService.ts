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

const ALREADY_REGISTERED = { error: 'that email address is already registered' } as const;
const STRANDED_INDEX_ATTEMPTS = 5;

function isConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: number }).code === 409;
}

function isPreconditionFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: number }).code === 412;
}

/**
 * How long a claim on an emailIndex row is respected before another
 * registration may treat it as stranded and take it over.
 *
 * `claimedAt` is stamped by claimRow() as the argument to `items.create` —
 * evaluated before that call, not after — so the claim write's own share of
 * the Cosmos SDK's throttling backoff (a ~30 second ceiling of accumulated
 * 429 retries before it gives up and throws) sits INSIDE the window this
 * grace period measures, not outside it. Worst case is an honest claim whose
 * own write eats the full ~30 seconds, checked by a second registration whose
 * read-then-decide also eats the full ~30 seconds: 30 + 30 lands right on
 * this `>=` comparison. So the real margin here is about 1x the SDK's ceiling,
 * not 2x.
 *
 * That corner is still safe to accept, not because the margin is generous but
 * because of what it costs to reach: BOTH writes must exhaust their backoff
 * AND the second must then succeed its takeover before the first's own create
 * lands. If the first's create then still lands, it 409s — the row already
 * points elsewhere — and it falls through to claimEmailIndex's own re-read
 * loop, landing on the already-disclosed stray-document residual (a stray
 * PENDING player with no index row) rather than a lockout. Sixty seconds is
 * still the right choice: shorter starts racing the SDK's own retries head-on
 * instead of merely tying with them in this corner; longer leaves a genuinely
 * stranded row's lockout looking permanent to the human on the other end.
 */
const CLAIM_GRACE_MS = 60_000;

/**
 * Is this claim old enough to be treated as abandoned?
 *
 * A row with no `claimedAt` predates this field, so it was written before this
 * code was deployed and is necessarily older than any grace period — stale by
 * construction. An unparseable value is treated the same way: it cannot be
 * evidence of a live in-flight registration, and refusing to heal such a row
 * would recreate the permanent lockout M1 exists to remove.
 */
function claimIsStale(index: EmailIndexDoc, now: number): boolean {
  if (index.claimedAt === undefined) return true;
  const claimedAt = Date.parse(index.claimedAt);
  if (Number.isNaN(claimedAt)) return true;
  return now - claimedAt >= CLAIM_GRACE_MS;
}

function claimRow(email: string, playerId: string): EmailIndexDoc {
  return { id: email, email, playerId, claimedAt: new Date().toISOString() };
}

/**
 * Claim the emailIndex row for `email` so it points at `playerId`. Two
 * simultaneous fresh registrations then have exactly one winner, and the
 * loser fails before writing anything else that would need cleaning up.
 *
 * If the row is already claimed, this does NOT automatically reject: it reads
 * the player the row points at. If that player exists, the address really is
 * taken. If it does not, the row *may* be stranded — but "no player behind it"
 * is not on its own sufficient, because there is a window between a claim and
 * its `players.create` in which a perfectly healthy registration looks exactly
 * like a dead one. Taking a row over in that window is how two registrations
 * end up with two PENDING players on one address, only one of which the index
 * can reach. So a takeover also requires the claim to be older than
 * CLAIM_GRACE_MS; inside the grace period we report the address as taken,
 * which is what it almost certainly is.
 *
 * What this guarantees, precisely:
 *
 *  - Two registrations for the same address that start within CLAIM_GRACE_MS of
 *    each other can never both create a player: the first one to land the row
 *    holds it, and the second is refused before it writes anything.
 *  - A row whose claimant died is taken over once CLAIM_GRACE_MS has passed,
 *    under an If-Match replace, so the address never locks out permanently.
 *  - Two registrations racing for the *same stranded* row are serialised by
 *    Cosmos: only one If-Match replace can hold the etag, and the loser gets a
 *    412. It re-reads rather than giving up — either the winner's row now has a
 *    real player behind it (reject cleanly) or the winner is itself in its
 *    grace period (reject as taken) — bounded by STRANDED_INDEX_ATTEMPTS.
 *
 * What it does not guarantee: a registration whose `players.create` somehow
 * outlives the grace period can still have its row taken from under it. It then
 * fails its own compensating delete's ownership check (see releaseEmailIndex)
 * and leaves an orphan player behind — the residual is a stray PENDING document
 * with no index row, not a member who cannot sign in.
 */
async function claimEmailIndex(email: string, playerId: string): Promise<{ ok: true } | { error: string }> {
  try {
    await containers.emailIndex.items.create<EmailIndexDoc>(claimRow(email, playerId));
    return { ok: true };
  } catch (error) {
    if (!isConflict(error)) throw error;
  }

  for (let attempt = 0; attempt < STRANDED_INDEX_ATTEMPTS; attempt++) {
    const { resource: index } = await containers.emailIndex.item(email, email).read<EmailIndexDoc>();

    if (!index) {
      // The row vanished between our failed create and now (its previous
      // claimant's compensating delete just ran, or a takeover elsewhere
      // raced ahead of us) — try to claim it fresh.
      try {
        await containers.emailIndex.items.create<EmailIndexDoc>(claimRow(email, playerId));
        return { ok: true };
      } catch (error) {
        if (isConflict(error)) continue;
        throw error;
      }
    }

    const { resource: existingPlayer } = await containers.players
      .item(index.playerId, index.playerId)
      .read<PlayerDoc>();
    if (existingPlayer) return ALREADY_REGISTERED;

    // No player yet — but the claim may simply be in flight. Only an expired
    // claim is fair game.
    if (!claimIsStale(index, Date.now())) return ALREADY_REGISTERED;

    const etag = index._etag;
    if (etag === undefined) throw new Error('emailIndex document has no _etag; cannot claim it safely');
    try {
      await containers.emailIndex.item(email, email).replace<EmailIndexDoc>(
        claimRow(email, playerId),
        { accessCondition: { type: 'IfMatch', condition: etag } },
      );
      return { ok: true };
    } catch (error) {
      if (isPreconditionFailure(error)) continue; // lost the race for the stranded row — retry
      throw error;
    }
  }
  return { error: 'that email address is already registered — please try again' };
}

/**
 * Give back a claimed address after the registration behind it failed.
 *
 * Conditional, not a bare delete: once takeover exists the row under `email`
 * may already have been re-pointed at a third registration's player, and
 * deleting that would destroy a live claim. Best-effort throughout — the
 * caller is already unwinding a failure and must not be derailed by this.
 */
async function releaseEmailIndex(email: string, playerId: string): Promise<void> {
  try {
    const { resource: index } = await containers.emailIndex.item(email, email).read<EmailIndexDoc>();
    if (!index || index.playerId !== playerId) return; // not ours any more — leave it alone
    const etag = index._etag;
    await containers.emailIndex.item(email, email).delete(
      etag === undefined ? undefined : { accessCondition: { type: 'IfMatch', condition: etag } },
    );
  } catch {
    // Nothing useful to do: the address stays claimed and will self-heal once
    // its claim goes stale, which is the direction claimEmailIndex handles.
  }
}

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
  const playerId = `p_${crypto.randomUUID()}`;

  const claim = await claimEmailIndex(email, playerId);
  if ('error' in claim) return claim;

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
    // Release the claimed address so the player can try again — but only if it
    // is still ours to release.
    await releaseEmailIndex(email, playerId);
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

  const payload = { url: `${baseUrl}/api/auth/callback?token=${raw}` };
  try {
    // Fast path: the player is waiting, so try to get the link to them in seconds.
    await sendNow(player.email, 'MAGIC_LINK', payload);
  } catch {
    // A Brevo outage must not surface as an exception here — requestLink always
    // returns 200 regardless of membership, and a known address throwing while an
    // unknown one doesn't would make that observable. Fall back to the outbox so
    // the scheduled tick retries delivery; the token's 15-minute TTL still applies,
    // so a late link may have expired, which is acceptable.
    await queueEmail(player.email, 'MAGIC_LINK', payload);
  }
}

/** Exchange a raw token for a player id, consuming it so it cannot be reused. */
export async function consumeMagicLink(raw: string): Promise<string | null> {
  const id = sha256(raw);
  const { resource } = await containers.authTokens.item(id, id).read<{ playerId: string }>();
  if (!resource) return null;
  await containers.authTokens.item(id, id).delete().catch(() => undefined);
  return resource.playerId;
}
