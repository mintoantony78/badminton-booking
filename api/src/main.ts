import { createApp } from './server.js';
import { runTick } from './services/tickService.js';
import { ensureSchema } from './infra/schema.js';

const port = Number(process.env.PORT ?? 4280);

/**
 * Create any tables a newer version needs before serving, so an update never
 * needs a manual database step. If the database cannot be reached the server
 * starts anyway — requests then fail with a clear error, which is easier to
 * diagnose than a site that never comes up. SCHEMA_ON_START=0 skips it.
 */
const schemaReady = process.env.SCHEMA_ON_START === '0'
  ? Promise.resolve()
  : ensureSchema().then(
    (tables) => console.log(`database schema checked: ${tables} tables`),
    (error) => console.error('could not check the database schema on start:', error),
  );

void schemaReady.then(() => {
  createApp().listen(port, () => {
    console.log(`Badminton booking listening on http://localhost:${port}`);
  });
});

/**
 * Optional in-process cutoff tick, for hosts with no external scheduler. Left
 * unset, POST /api/cron/tick (with x-cron-secret) is the only way to run it,
 * exactly as before. A tick is idempotent, so running both is harmless.
 */
const minutes = Number(process.env.TICK_INTERVAL_MINUTES ?? 0);
if (minutes > 0) {
  let running = false;
  setInterval(() => {
    if (running) return;
    running = true;
    runTick()
      .then((result) => console.log('tick', result))
      .catch((error) => console.error('tick failed', error))
      .finally(() => { running = false; });
  }, minutes * 60_000);
  console.log(`Cutoff tick runs every ${minutes} minute(s)`);
}
