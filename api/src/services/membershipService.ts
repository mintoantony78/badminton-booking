import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fromSqlTime, isDuplicateKey, nowSql, run, select, toSqlTime, transaction, type Queryable } from '../infra/db.js';
import { queueEmail, sendNow } from '../infra/email.js';
import { adminEmails, insertPlayer } from '../infra/players.js';
import type { TemplateId } from '../emails/templates.js';
import { fillEmailTemplate, type MembershipForm } from '../domain/membership.js';
import type { PlayerDoc } from '../domain/types.js';
import { bootstrapAdmins, findPlayerByEmail, overHourlyLimit } from './playerService.js';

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
 * used to find out who is: an existing member is emailed a note instead.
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
    await deliver(email, 'MEMBERSHIP_ALREADY_REGISTERED', { name: existing.name });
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

/* ---------- the editable "thanks for registering" email ---------- */

const DEFAULT_THANKS = `Subject: Thank you for registering with Manchester Titans Sporting Club

Dear {firstName},

Thank you for registering with Manchester Titans Sporting Club. We have received your membership form and the club admin team will review it.

We will get back to you by email soon.

Kind regards,
Manchester Titans Sporting Club`;

/**
 * The thank-you email's file: MEMBERSHIP_THANKS_TEMPLATE if set (a path
 * outside the app folder survives redeploys), else api/templates/membership-thanks.txt.
 */
function thanksTemplatePath(): string {
  return process.env.MEMBERSHIP_THANKS_TEMPLATE
    || fileURLToPath(new URL('../../templates/membership-thanks.txt', import.meta.url));
}

/** Read on every send, so an edit to the file applies without a restart. */
export function thanksEmail(form: MembershipForm): { subject: string; text: string } {
  const { firstName, lastName, email } = form.applicant;
  const values = { firstName, lastName, fullName: `${firstName} ${lastName}`, email };
  const path = thanksTemplatePath();
  try {
    const filled = fillEmailTemplate(readFileSync(path, 'utf8'), values);
    if (filled) return filled;
    console.error(`${path} has no "Subject:" line or no body; sending the built-in thank-you email instead`);
  } catch (error) {
    console.error(`could not read ${path}; sending the built-in thank-you email instead:`, error);
  }
  return fillEmailTemplate(DEFAULT_THANKS, values)!;
}

/* ---------- confirming the email address ---------- */

const flag = (answer: 'yes' | 'no'): number => (answer === 'yes' ? 1 : 0);
const orNull = (value: string): string | null => (value ? value : null);

async function insertMemberDetails(
  playerId: string, form: MembershipForm, submittedAt: string, q: Queryable,
): Promise<void> {
  const { applicant: a, emergency: e, health: h } = form;
  await run(
    `INSERT INTO member_details (
       player_id, first_name, last_name, mobile, home_phone, date_of_birth, address, postcode,
       emergency_first_name, emergency_last_name, emergency_mobile, emergency_home_phone, emergency_email,
       activity_restrictions, activity_restrictions_details, medical_conditions, medical_conditions_details,
       medication, allergies, allergies_details, consent_rules, consent_privacy, consent_truthful,
       signature, submitted_at, verified_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      playerId, a.firstName, a.lastName, a.mobile, orNull(a.homePhone), a.dateOfBirth, a.address, a.postcode,
      e.firstName, e.lastName, e.mobile, orNull(e.homePhone), orNull(e.email),
      flag(h.activityRestrictions), orNull(h.activityRestrictionsDetails),
      flag(h.medicalConditions), orNull(h.medicalConditionsDetails),
      orNull(h.medication), flag(h.allergies), orNull(h.allergiesDetails),
      1, 1, 1, form.signature, submittedAt, nowSql(),
    ],
    q,
  );
}

export type VerifyOutcome = 'verified' | 'invalid' | 'already-registered';

/**
 * Confirm an email address from its link. In one transaction: create the
 * player as DEACTIVATED (they cannot sign in or book until an admin
 * reactivates them with a rank and category), store their form in
 * member_details, and delete the pending form. Then thank the applicant
 * and tell the admins. The token works once: the row is locked and deleted.
 */
export async function verifyApplication(raw: string): Promise<VerifyOutcome> {
  if (!raw || raw.length > 100) return 'invalid';
  const hash = sha256(raw);

  const outcome = await transaction(async (conn) => {
    const [row] = await select<{ id: string; email: string; name: string; details: unknown; token_expires_at: string; created_at: string }>(
      "SELECT id, email, name, details, token_expires_at, created_at FROM membership_applications WHERE token_hash = ? AND status = 'UNVERIFIED' FOR UPDATE",
      [hash], conn,
    );
    if (!row) return null;
    if (Date.parse(fromSqlTime(row.token_expires_at)) <= Date.now()) return null;

    const form = (typeof row.details === 'string' ? JSON.parse(row.details) : row.details) as MembershipForm;
    // Superseded either way: by this member, or by whoever has the address already.
    await run("DELETE FROM membership_applications WHERE email = ? AND status = 'UNVERIFIED'", [row.email], conn);

    // Club admins listed in ADMIN_EMAILS are let straight in, as when they register any other way.
    const isAdmin = bootstrapAdmins().includes(row.email);
    const now = new Date().toISOString();
    const player: PlayerDoc = {
      id: `p_${crypto.randomUUID()}`,
      email: row.email,
      name: row.name,
      phone: form.applicant.mobile,
      rank: null,
      categoryId: null,
      status: isAdmin ? 'APPROVED' : 'DEACTIVATED',
      isAdmin,
      createdAt: now,
      ...(isAdmin ? { approvedAt: now, approvedBy: 'bootstrap' } : {}),
    };
    try {
      await insertPlayer(player, conn);
    } catch (error) {
      // Someone with this address became a member between the form and the
      // click (an admin added them, or a second form was confirmed first).
      if (isDuplicateKey(error)) return { kind: 'already-registered' as const };
      throw error;
    }
    await insertMemberDetails(player.id, form, row.created_at, conn);
    return { kind: 'verified' as const, player, form };
  });

  if (!outcome) return 'invalid';
  if (outcome.kind === 'already-registered') return 'already-registered';

  const { player, form } = outcome;
  await deliver(player.email, 'MEMBERSHIP_THANKS', thanksEmail(form));
  for (const admin of await adminEmails()) {
    await queueEmail(admin, 'MEMBERSHIP_ADMIN_NOTICE', { name: player.name, email: player.email });
  }
  return 'verified';
}

/* ---------- the admin view ---------- */

interface DetailsRow {
  first_name: string; last_name: string; mobile: string; home_phone: string | null;
  date_of_birth: string | Date; address: string; postcode: string;
  emergency_first_name: string; emergency_last_name: string; emergency_mobile: string;
  emergency_home_phone: string | null; emergency_email: string | null;
  activity_restrictions: number; activity_restrictions_details: string | null;
  medical_conditions: number; medical_conditions_details: string | null;
  medication: string | null; allergies: number; allergies_details: string | null;
  signature: string; submitted_at: string; verified_at: string; email: string;
}

const yesNo = (value: number): 'yes' | 'no' => (value ? 'yes' : 'no');

/** A DATE column comes back as a string or a Date depending on the driver's settings. */
function isoDate(value: string | Date): string {
  if (typeof value === 'string') return value.slice(0, 10);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

/** A member's membership form, for admins only. Null if they never sent one. */
export async function applicationForPlayer(playerId: string): Promise<
  { submittedAt: string; verifiedAt: string | null; form: MembershipForm } | null
> {
  const [d] = await select<DetailsRow>(
    'SELECT d.*, p.email FROM member_details d JOIN players p ON p.id = d.player_id WHERE d.player_id = ?', [playerId],
  );
  if (!d) return null;
  return {
    submittedAt: fromSqlTime(d.submitted_at),
    verifiedAt: fromSqlTime(d.verified_at),
    form: {
      applicant: {
        firstName: d.first_name, lastName: d.last_name, mobile: d.mobile, homePhone: d.home_phone ?? '',
        email: d.email, dateOfBirth: isoDate(d.date_of_birth), address: d.address, postcode: d.postcode,
      },
      emergency: {
        firstName: d.emergency_first_name, lastName: d.emergency_last_name, mobile: d.emergency_mobile,
        homePhone: d.emergency_home_phone ?? '', email: d.emergency_email ?? '',
      },
      health: {
        activityRestrictions: yesNo(d.activity_restrictions),
        activityRestrictionsDetails: d.activity_restrictions_details ?? '',
        medicalConditions: yesNo(d.medical_conditions),
        medicalConditionsDetails: d.medical_conditions_details ?? '',
        medication: d.medication ?? '',
        allergies: yesNo(d.allergies),
        allergiesDetails: d.allergies_details ?? '',
      },
      consents: { rules: true, privacy: true, truthful: true },
      signature: d.signature,
    },
  };
}
