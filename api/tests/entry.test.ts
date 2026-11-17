import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';

/**
 * Hosts that run Node behind LiteSpeed (Hostinger among them) load the entry
 * file with require(), not `node server.js`. Node refuses to require() an ES
 * module graph that uses top-level await (ERR_REQUIRE_ASYNC_MODULE), which
 * took the deployed site down with a 503 once. This loads server.js exactly
 * that way and waits for the server to start listening.
 *
 * No database is needed: the connection pool is only opened by a request.
 */
describe('server.js, the entry file', () => {
  it('starts when loaded with require(), the way LiteSpeed loads it', async () => {
    const child = spawn(process.execPath, ['-e', "require('./server.js')"], {
      cwd: process.cwd(),
      env: { ...process.env, PORT: '0', TICK_INTERVAL_MINUTES: '', SCHEMA_ON_START: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += String(chunk); });
    child.stderr.on('data', (chunk) => { output += String(chunk); });

    try {
      const started = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 20_000);
        const check = () => {
          if (output.includes('listening on')) { clearTimeout(timer); resolve(true); }
        };
        child.stdout.on('data', check);
        child.on('exit', () => { clearTimeout(timer); resolve(false); });
      });
      expect(output).not.toContain('ERR_REQUIRE');
      expect(started, output).toBe(true);
    } finally {
      child.kill();
    }
  }, 30_000);
});
