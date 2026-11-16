/**
 * Load api/.env into process.env, if the file exists.
 *
 * Settings already in the real environment win, so a host's own
 * environment-variable screen can override the file. A missing file is not an
 * error: on a host that sets everything in its control panel there is none.
 *
 * Used by server.js and, through `node --import ./load-env.js`, by the npm
 * scripts (migrate, seed, dev), so every way of starting the code reads the
 * same settings.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = join(dirname(fileURLToPath(import.meta.url)), '.env');

if (existsSync(file)) {
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
