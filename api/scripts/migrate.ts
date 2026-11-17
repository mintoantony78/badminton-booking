/**
 * Create every table in db/schema.sql. Idempotent — safe to re-run. The server
 * also does this itself every time it starts, so this is only needed to set
 * up a database before the server has ever run against it. The database
 * itself must exist (docker-compose.yml creates it; on a host, create it once
 * in the control panel).
 */
import { fileURLToPath } from 'node:url';
import { ensureSchema } from '../src/infra/schema.js';

export async function migrate(): Promise<void> {
  console.log(`schema ready: ${await ensureSchema()} tables`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await migrate();
}
