#!/usr/bin/env node
/**
 * Run the cutoff job once against the local demo: finalise slots past their
 * cutoff, close finished ones, and deliver queued email (in the demo, into
 * api/.local/mail/). The same thing the hourly scheduler does in production.
 *
 *   npm run tick
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const envFile = join(dirname(fileURLToPath(import.meta.url)), '..', 'api', '.env');
let secret = process.env.CRON_SECRET;
if (!secret) {
  try {
    secret = /^CRON_SECRET=(.*)$/m.exec(readFileSync(envFile, 'utf8'))?.[1]?.trim();
  } catch {
    // no api/.env — fall through to the error below
  }
}
if (!secret) {
  console.error('No CRON_SECRET found in the environment or api/.env.');
  process.exit(1);
}

const base = process.env.DEMO_URL ?? 'http://localhost:4280';
try {
  const res = await fetch(`${base}/api/cron/tick`, { method: 'POST', headers: { 'x-cron-secret': secret } });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  console.log(`Cutoff job ran: ${body.finalised} slot(s) finalised, ${body.completed} completed, `
    + `${body.cancelled} cancelled, ${body.sent} email(s) delivered${body.failed ? `, ${body.failed} failed` : ''}.`);
  if (body.sent) console.log('New emails are in api/.local/mail/.');
} catch (error) {
  console.error(`Could not run the cutoff job at ${base}: ${error.message}`);
  console.error('Is the demo running? Start it with: npm run demo');
  process.exit(1);
}
