import { mkdirSync, writeFileSync } from 'node:fs';
import nodemailer, { type Transporter } from 'nodemailer';
import { db, nowSql, run, select, type Queryable } from './db.js';
import { render, type TemplateId } from '../emails/templates.js';

export const MAX_ATTEMPTS = 5;

const MAIL_DIR = '.local/mail';

/**
 * Local-only transport. Gated on EMAIL_TRANSPORT so the production path is
 * byte-identical when it is unset: a demo that silently swallowed real mail
 * would be worse than one that cannot send it at all.
 */
function writeToConsole(to: string, template: TemplateId, payload: Record<string, unknown>): void {
  const { subject, text } = render(template, payload);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = `To: ${to}\nTemplate: ${template}\nSubject: ${subject}\n\n${text}\n`;

  mkdirSync(MAIL_DIR, { recursive: true });
  writeFileSync(`${MAIL_DIR}/${stamp}-${template}.txt`, file, 'utf8');
  console.log(`\n=== EMAIL -> ${to} [${template}] ===\n${subject}\n\n${text}\n=== end ===\n`);
}

interface OutboxRow {
  id: string;
  to_address: string;
  template: TemplateId;
  payload: Record<string, unknown> | string;
  attempts: number;
}

// Lazily created and cached: building it opens a pooled connection to the
// SMTP host, so it must not happen once per email.
let smtpTransport: Transporter | undefined;

function getSmtpTransport(): Transporter {
  if (!smtpTransport) {
    smtpTransport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT ?? 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return smtpTransport;
}

async function transmit(to: string, template: TemplateId, payload: Record<string, unknown>): Promise<void> {
  if (process.env.EMAIL_TRANSPORT === 'console') {
    writeToConsole(to, template, payload);
    return;
  }

  const { subject, text } = render(template, payload);

  // SMTP_HOST wins over Brevo when both happen to be set, so switching
  // providers is a matter of adding one block of vars, not deleting the other.
  if (process.env.SMTP_HOST) {
    const from = process.env.SMTP_FROM;
    if (!from) throw new Error('SMTP_FROM must be set when SMTP_HOST is configured');
    await getSmtpTransport().sendMail({ from, to, subject, text });
    return;
  }

  const apiKey = process.env.BREVO_API_KEY;
  const sender = process.env.BREVO_SENDER;
  if (!apiKey || !sender) throw new Error('SMTP_HOST or BREVO_API_KEY/BREVO_SENDER must be set');

  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': apiKey, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { email: sender, name: 'Court Booking' },
      to: [{ email: to }],
      subject,
      textContent: text,
    }),
  });

  if (!response.ok) {
    throw new Error(`brevo responded ${response.status}: ${await response.text()}`);
  }
}

/**
 * Queue a notification. Never sends inline, so a mail outage cannot fail a
 * booking. Pass a transaction's connection to queue it atomically with the
 * change it describes.
 */
export async function queueEmail(
  to: string,
  template: TemplateId,
  payload: Record<string, unknown>,
  q: Queryable = db(),
): Promise<void> {
  await run(
    "INSERT INTO outbox (id, to_address, template, payload, status, attempts, last_error, created_at) VALUES (?, ?, ?, ?, 'PENDING', 0, NULL, ?)",
    [`eml_${crypto.randomUUID()}`, to, template, JSON.stringify(payload), nowSql()],
    q,
  );
}

/** Magic links only: the player is waiting, so a failure must reach them. */
export async function sendNow(
  to: string,
  template: TemplateId,
  payload: Record<string, unknown>,
): Promise<void> {
  await transmit(to, template, payload);
}

/** Bounded retries for recording a successful send, so a transient database blip doesn't strand the row. */
const SENT_WRITE_ATTEMPTS = 3;

export async function dispatchOutbox(limit = 50): Promise<{ sent: number; failed: number }> {
  const rows = await select<OutboxRow>(
    "SELECT id, to_address, template, payload, attempts FROM outbox WHERE status IN ('PENDING', 'FAILED') AND attempts < ? ORDER BY created_at ASC LIMIT ?",
    [MAX_ATTEMPTS, limit],
  );

  let sent = 0;
  let failed = 0;

  for (const row of rows) {
    // MySQL returns a JSON column already parsed; MariaDB stores JSON as text.
    const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) as Record<string, unknown> : row.payload;

    // Failure mode 1: the send itself failed. Nothing was delivered, so it is
    // always safe to mark this row FAILED/retriable.
    try {
      await transmit(row.to_address, row.template, payload);
    } catch (error) {
      console.error(`dispatchOutbox: could not send ${row.template} to ${row.to_address} (attempt ${row.attempts + 1}):`, error);
      await run(
        "UPDATE outbox SET status = 'FAILED', attempts = attempts + 1, last_error = ? WHERE id = ?",
        [String(error), row.id],
      );
      failed++;
      continue;
    }

    // Failure mode 2: the send succeeded, but recording that fact failed. This
    // must never be folded into the catch above — that is what would let a
    // delivered email be marked FAILED and re-sent by the next tick.
    let recorded = false;
    let lastWriteError: unknown;
    for (let attempt = 0; attempt < SENT_WRITE_ATTEMPTS && !recorded; attempt++) {
      try {
        await run("UPDATE outbox SET status = 'SENT', attempts = attempts + 1, last_error = NULL WHERE id = ?", [row.id]);
        recorded = true;
      } catch (error) {
        lastWriteError = error;
      }
    }
    sent++;
    if (!recorded) {
      console.error(
        `dispatchOutbox: sent ${row.id} to ${row.to_address} (${row.template}) but failed to record its SENT status `
        + `after ${SENT_WRITE_ATTEMPTS} attempts — it will be re-sent on the next tick until the database recovers`,
        lastWriteError,
      );
    }
  }

  return { sent, failed };
}
