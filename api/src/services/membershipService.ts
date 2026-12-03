import { createHash, randomBytes } from 'node:crypto';
import { fromSqlTime, nowSql, run, select, toSqlTime, transaction } from '../infra/db.js';
import { queueEmail, sendNow } from '../infra/email.js';
import type { TemplateId } from '../emails/templates.js';
import type { MembershipForm } from '../domain/membership.js';
import { findPlayerByEmail, overHourlyLimit, registerPlayer } from './playerService.js';

const VERIFY_TTL_MS = 24 * 3_600_000;
/** Applications one network address may send in an hour. */
const PER_IP_PER_HOUR = 10;
/** Verification emails one address may be sent in an hour. */
const PER_EMAIL_PER_HOUR = 3;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

async function deliver(to: string, template: TemplateId, payload: Record<string, unknown>): Promise<void> {
  try {
    await sendNow(to, template, payload);
  } catch (error) {
    console.error(`${template} to ${to} could not be sent now; queued for retry:`, error);
    await queueEmail(to, template, payload);
  }
}

export type SubmitOutcome = 'sent' | 'rate-limited';

/**
 * Store a validated form and email its verification link. The answer is the
 * same whether or not the address is already a member, so the form cannot be
 * used to find out who is: an existing member is emailed a reminder instead.
 */
export async function submitApplication(
  form: MembershipForm,
  ip: string | undefined,
  baseUrl: string,
): Promise<SubmitOutcome> {
  if (ip && await overHourlyLimit('ma_ip', ip, PER_IP_PER_HOUR)) return 'rate-limited';

  const email = form.applicant.email;
  // Over the per-address limit: say nothing different, send nothing more.
  if (await overHourlyLimit('ma_em', email, PER_EMAIL_PER_HOUR)) return 'sent';

  const existing = await findPlayerByEmail(email);
  if (existing) {
    await deliver(email, 'MEMBERSHIP_ALREADY_REGISTERED', { name: existing.name, url: `${baseUrl}/sign-in` });
    return 'sent';
  }

  const raw = randomBytes(32).toString('base64url');
  const name = `${form.applicant.firstName} ${form.applicant.lastName}`;
  await run(
    `INSERT INTO membership_applications
       (id, email, name, details, status, token_hash, token_expires_at, submitted_ip, created_at)
     VALUES (?, ?, ?, ?, 'UNVERIFIED', ?, ?, ?, ?)`,
    [
      `ma_${crypto.randomUUID()}`, email, name, JSON.stringify(form), sha256(raw),
      toSqlTime(new Date(Date.now() + VERIFY_TTL_MS).toISOString()), ip?.slice(0, 64) ?? null, nowSql(),
    ],
  );

  await deliver(email, 'MEMBERSHIP_VERIFY', {
    name: form.applicant.firstName,
    url: `${baseUrl}/membership/verify?token=${raw}`,
  });
  return 'sent';
}

export type VerifyOutcome = 'verified' | 'invalid' | 'already-registered';

/**
 * Confirm an email address from its link: mark the form verified and create
 * the PENDING player an admin then approves. The token is single-use — the
 * row is locked and its hash cleared in the same transaction.
 */
export async function verifyApplication(raw: string): Promise<VerifyOutcome> {
  if (!raw || raw.length > 100) return 'invalid';
  const hash = sha256(raw);

  const claimed = await transaction(async (conn) => {
    const [row] = await select<{ id: string; email: string; name: string; details: unknown; token_expires_at: string }>(
      "SELECT id, email, name, details, token_expires_at FROM membership_applications WHERE token_hash = ? AND status = 'UNVERIFIED' FOR UPDATE",
      [hash], conn,
    );
    if (!row) return null;
    if (Date.parse(fromSqlTime(row.token_expires_at)) <= Date.now()) return null;
    await run(
      "UPDATE membership_applications SET status = 'VERIFIED', token_hash = NULL, verified_at = ? WHERE id = ?",
      [nowSql(), row.id], conn,
    );
    return row;
  });
  if (!claimed) return 'invalid';

  const details = (typeof claimed.details === 'string' ? JSON.parse(claimed.details) : claimed.details) as MembershipForm;
  const result = await registerPlayer({ name: claimed.name, email: claimed.email, phone: details.applicant.mobile });
  if ('error' in result) {
    // Someone with this address became a member between the form and the
    // click (an admin added them, or a second form was verified first). Keep
    // the form with that member so an admin can still read it.
    const player = await findPlayerByEmail(claimed.email);
    if (player) await run('UPDATE membership_applications SET player_id = ? WHERE id = ?', [player.id, claimed.id]);
    return 'already-registered';
  }

  await run('UPDATE membership_applications SET player_id = ? WHERE id = ?', [result.player.id, claimed.id]);
  // Any other forms sent for the same address are now superseded.
  await run(
    "DELETE FROM membership_applications WHERE email = ? AND status = 'UNVERIFIED'",
    [claimed.email],
  );
  return 'verified';
}

/** The verified form behind a player, newest first, for admins only. */
export async function applicationForPlayer(playerId: string): Promise<
  { submittedAt: string; verifiedAt: string | null; form: MembershipForm } | null
> {
  const [row] = await select<{ details: unknown; created_at: string; verified_at: string | null }>(
    "SELECT details, created_at, verified_at FROM membership_applications WHERE player_id = ? AND status = 'VERIFIED' ORDER BY created_at DESC LIMIT 1",
    [playerId],
  );
  if (!row) return null;
  return {
    submittedAt: fromSqlTime(row.created_at),
    verifiedAt: fromSqlTime(row.verified_at),
    form: (typeof row.details === 'string' ? JSON.parse(row.details) : row.details) as MembershipForm,
  };
}
