import { mkdirSync, writeFileSync } from 'node:fs';
import nodemailer, { type Transporter } from 'nodemailer';
import { containers } from './cosmos.js';
import { render, type TemplateId } from '../emails/templates.js';

export const MAX_ATTEMPTS = 5;

const MAIL_DIR = '.local/mail';

/**
 * Local-only transport. Gated on EMAIL_TRANSPORT so the production path is
 * byte-identical when it is unset: a demo that silently swallowed real mail
 * would be worse than one that cannot send it at all.
 */
function writeToConsole(to: string, template: TemplateId, payload: Record<string, unknown>): void {
  // templates.ts exports `render`, returning { subject, text } — not `body`.
  const { subject, text } = render(template, payload);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = `To: ${to}\nTemplate: ${template}\nSubject: ${subject}\n\n${text}\n`;

  mkdirSync(MAIL_DIR, { recursive: true });
  writeFileSync(`${MAIL_DIR}/${stamp}-${template}.txt`, file, 'utf8');
  console.log(`\n=== EMAIL -> ${to} [${template}] ===\n${subject}\n\n${text}\n=== end ===\n`);
}

interface OutboxDoc {
  id: string;
  to: string;
  template: TemplateId;
  payload: Record<string, unknown>;
  status: 'PENDING' | 'SENT' | 'FAILED';
  attempts: number;
  lastError: string | null;
  createdAt: string;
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

/** Queue a notification. Never sends inline, so a Brevo outage cannot fail a booking. */
export async function queueEmail(
  to: string,
  template: TemplateId,
  payload: Record<string, unknown>,
): Promise<void> {
  const doc: OutboxDoc = {
    id: `eml_${crypto.randomUUID()}`,
    to, template, payload,
    status: 'PENDING', attempts: 0, lastError: null,
    createdAt: new Date().toISOString(),
  };
  await containers.outbox.items.create(doc);
}

/** Magic links only: the player is waiting, so a failure must reach them. */
export async function sendNow(
  to: string,
  template: TemplateId,
  payload: Record<string, unknown>,
): Promise<void> {
  await transmit(to, template, payload);
}

/** Bounded retries for recording a successful send, so a transient Cosmos blip doesn't strand the row. */
const SENT_WRITE_ATTEMPTS = 3;

/**
 * Last resort once the SENT write will not stick: advance `attempts` alone.
 *
 * This is what keeps MAX_ATTEMPTS bounding the damage. The dispatch query below
 * selects on `status IN ("PENDING","FAILED") AND attempts < @max`, so a row left
 * PENDING with its original `attempts` is re-selected on every tick, forever —
 * and since the send itself succeeds each time, the member receives the same
 * email indefinitely. Advancing the counter caps that at MAX_ATTEMPTS.
 *
 * A patch, not another replace: it is the smallest write the API offers — one
 * incr on one field, no document body — so it can still land when a whole-
 * document replace cannot (an oversized or mis-shaped stored document is one of
 * the faults that produces exactly this failure mode). It is not a different
 * document or a different partition, so a container- or partition-level write
 * fault defeats it too; the caller logs that case as the unbounded one.
 */
async function advanceAttempts(id: string): Promise<boolean> {
  try {
    await containers.outbox.item(id, id).patch([{ op: 'incr', path: '/attempts', value: 1 }]);
    return true;
  } catch {
    return false;
  }
}

export async function dispatchOutbox(limit = 50): Promise<{ sent: number; failed: number }> {
  const { resources } = await containers.outbox.items.query<OutboxDoc>({
    query: 'SELECT TOP @limit * FROM c WHERE c.status IN ("PENDING", "FAILED") AND c.attempts < @max ORDER BY c.createdAt ASC',
    parameters: [{ name: '@limit', value: limit }, { name: '@max', value: MAX_ATTEMPTS }],
  }).fetchAll();

  let sent = 0;
  let failed = 0;

  for (const doc of resources) {
    const attempts = doc.attempts + 1;

    // Failure mode 1: the send itself failed. Nothing was delivered, so it is
    // always safe to mark this row FAILED/retriable.
    try {
      await transmit(doc.to, doc.template, doc.payload);
    } catch (error) {
      await containers.outbox.item(doc.id, doc.id).replace({
        ...doc, status: 'FAILED', attempts, lastError: String(error),
      });
      failed++;
      continue;
    }

    // Failure mode 2: the send succeeded, but recording that fact failed. This
    // must never be folded into the same catch as above — doing so is exactly
    // what let a delivered email get marked FAILED and re-sent by the next
    // tick. Retry the bookkeeping write a few times; if it still doesn't stick,
    // log loudly rather than silently leaving the row eligible for a duplicate
    // send with no trace of the problem.
    let recorded = false;
    let lastWriteError: unknown;
    for (let attempt = 0; attempt < SENT_WRITE_ATTEMPTS && !recorded; attempt++) {
      try {
        await containers.outbox.item(doc.id, doc.id).replace({ ...doc, status: 'SENT', attempts, lastError: null });
        recorded = true;
      } catch (error) {
        lastWriteError = error;
      }
    }
    sent++;
    if (!recorded) {
      const bounded = await advanceAttempts(doc.id);
      console.error(
        `dispatchOutbox: sent ${doc.id} to ${doc.to} (${doc.template}) but failed to record its SENT status after ${SENT_WRITE_ATTEMPTS} attempts — `
        + (bounded
          ? `the row stays PENDING and will be re-sent, but attempts is now ${attempts} of ${MAX_ATTEMPTS}, so the duplicates are bounded`
          : 'and its attempts counter could not be advanced either, so it will be re-sent on every later tick until the write fault is cleared — investigate now'),
        lastWriteError,
      );
    }
  }

  return { sent, failed };
}
