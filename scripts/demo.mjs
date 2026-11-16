#!/usr/bin/env node
/**
 * One command for the whole local demo:
 *
 *   npm run demo                 start everything, reset the demo data, open the browser
 *   npm run demo -- --keep-data  start everything but keep whatever is in the database
 *   npm run demo -- --fresh      throw the database away first (also resets sign-in limits)
 *   npm run demo -- --no-open    do not open a browser
 *
 * It starts MySQL in Docker, installs dependencies the first time, creates
 * the tables, loads the demo data, builds the React app, starts the server on
 * http://localhost:4280 and prints a one-click sign-in link for every demo
 * account. Ctrl+C stops the server; MySQL keeps running for next time
 * (`docker compose stop mysql` stops it too).
 *
 * The one-click links use the API's demo-only dev-login route, enabled here
 * with a fresh random key for this run only. It is never written to api/.env.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const API = join(ROOT, 'api');
const WEB = join(ROOT, 'web');
const PORT = 4280;
const BASE = `http://localhost:${PORT}`;
const CONTAINER = 'badminton-mysql';

const args = new Set(process.argv.slice(2));
const keepData = args.has('--keep-data');
const fresh = args.has('--fresh');
const openBrowser = !args.has('--no-open');

const ACCOUNTS = [
  ['admin', 'Ada — club admin', 6],
  ['bo', 'Bo', 2], ['cleo', 'Cleo', 3], ['dev', 'Dev', 10], ['eze', 'Eze', 14],
  ['fay', 'Fay', 50], ['gus', 'Gus', 51], ['hana', 'Hana', 55], ['ivo', 'Ivo', 60],
];

// ---------- output ----------

const colour = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (text) => (colour ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = paint('1');
const dim = paint('2');
const green = paint('32');
const red = paint('31');
const cyan = paint('36');

let stepNo = 0;
const step = (text) => console.log(`\n${cyan(`[${++stepNo}]`)} ${bold(text)}`);
const ok = (text) => console.log(`    ${green('✓')} ${text}`);

function fail(text, hint) {
  console.error(`\n${red('✗')} ${bold(text)}`);
  if (hint) console.error(`  ${hint}`);
  process.exit(1);
}

// ---------- helpers ----------

/** Run a command to completion, streaming its output; exit the demo if it fails. */
function run(command, commandArgs, cwd, what) {
  const result = spawnSync(command, commandArgs, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) fail(`${what} failed`, `Command: ${command} ${commandArgs.join(' ')}  (in ${cwd})`);
}

/** Run a command quietly and return its trimmed stdout, or null if it failed. */
function capture(command, commandArgs) {
  const result = spawnSync(command, commandArgs, { encoding: 'utf8', shell: process.platform === 'win32' });
  return result.status === 0 ? result.stdout.trim() : null;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function portFree(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port);
  });
}

function openUrl(url) {
  if (process.platform === 'win32') {
    // cmd's start: the empty title stops it reading the URL as one, and & must be escaped.
    spawn('cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')],
      { stdio: 'ignore', detached: true, windowsVerbatimArguments: true }).unref();
    return;
  }
  spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
}

// ---------- the demo ----------

console.log(bold('\nBadminton Court Booking — local demo'));

step('Checking prerequisites');
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 20 || (major === 20 && minor < 6)) fail(`Node ${process.versions.node} is too old`, 'Install Node 20.6 or newer.');
ok(`Node ${process.versions.node}`);
if (capture('docker', ['info', '--format', '{{.ServerVersion}}']) === null) {
  fail('Docker is not running', 'Start Docker Desktop, wait until it says it is running, then run this again.');
}
ok('Docker is running');
if (!(await portFree(PORT))) {
  fail(`Port ${PORT} is already in use`,
    'Is a previous demo or `npm run dev` still running? Stop it (Ctrl+C in its window) and try again.\n  '
    + (process.platform === 'win32'
      ? `To find what holds it: netstat -ano | findstr :${PORT}   (the last column is the process id)`
      : `To find what holds it: lsof -i :${PORT}`));
}
ok(`Port ${PORT} is free`);
if (!existsSync(join(API, '.env'))) {
  copyFileSync(join(API, '.env.example'), join(API, '.env'));
  ok('Created api/.env from api/.env.example');
} else {
  ok('api/.env exists');
}

step('Starting MySQL');
if (fresh) {
  run('docker', ['compose', 'down', '-v'], ROOT, 'Removing the old database');
  ok('Old database removed');
}
run('docker', ['compose', 'up', '-d', 'mysql'], ROOT, 'Starting MySQL');
for (let waited = 0; ; waited += 2) {
  const health = capture('docker', ['inspect', '-f', '{{.State.Health.Status}}', CONTAINER]);
  if (health === 'healthy') break;
  if (waited >= 180) fail('MySQL did not become healthy within 3 minutes', `Check: docker logs ${CONTAINER}`);
  if (waited % 10 === 0) console.log(dim(`    waiting for MySQL (${health ?? 'starting'})…`));
  await wait(2000);
}
// The test database the integration suite uses is created on a fresh volume;
// on an older one it may be missing. Harmless to repeat.
spawnSync('docker', ['exec', CONTAINER, 'mysql', '-uroot', '-plocal-root-password', '-e',
  "CREATE DATABASE IF NOT EXISTS badminton_test; GRANT ALL PRIVILEGES ON badminton_test.* TO 'badminton'@'%';"],
{ stdio: 'ignore' });
ok('MySQL is up on localhost:3306');

step('Installing dependencies (first run only)');
for (const [dir, name] of [[API, 'api'], [WEB, 'web']]) {
  if (existsSync(join(dir, 'node_modules'))) {
    ok(`${name}: already installed`);
  } else {
    run('npm', ['ci', '--no-audit', '--no-fund'], dir, `Installing ${name} dependencies`);
    ok(`${name}: installed`);
  }
}

step('Preparing the database');
run('npm', ['run', '--silent', 'migrate'], API, 'Creating the tables');
if (keepData) {
  ok('Kept the existing data (--keep-data)');
} else {
  run('npm', ['run', '--silent', 'seed'], API, 'Loading the demo data');
  ok('Demo data loaded: 9 members, 7 slots, a £5/hour rate');
}

step('Building the React app');
run('npm', ['run', '--silent', 'build'], WEB, 'Building the web app');
ok('Built api/public');

step('Starting the server');
const devKey = randomBytes(12).toString('hex');
// server.js, the same entry file a host starts, so the demo exercises it too.
const server = spawn(process.execPath, ['server.js'], {
  cwd: API,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    PORT: String(PORT),
    PUBLIC_BASE_URL: BASE,
    EMAIL_TRANSPORT: 'console',
    LOCAL_DEV: '1',
    DEV_AUTH_KEY: devKey,
  },
});
let serverExited = false;
let shuttingDown = false;
server.on('exit', (code) => {
  serverExited = true;
  if (!shuttingDown) {
    console.error(red(`\nThe server stopped unexpectedly (exit code ${code}).`));
    process.exit(code ?? 1);
  }
});
// Show the server's own output, indented, so emails and errors stay visible.
const relay = (stream, out) => stream.on('data', (chunk) => {
  for (const line of String(chunk).split(/\r?\n/)) if (line) out.write(`${dim('  │')} ${line}\n`);
});

for (let waited = 0; ; waited += 500) {
  if (serverExited) fail('The server failed to start', 'See the error above.');
  try {
    const res = await fetch(`${BASE}/api/me`);
    if (res.status === 401) break;
  } catch {
    // not listening yet
  }
  if (waited >= 30_000) fail('The server did not answer within 30 seconds');
  await wait(500);
}
ok(`Server running at ${BASE}`);

// ---------- the welcome ----------

const signIn = (user) => `${BASE}/api/auth/dev-login?email=${user}@example.com&key=${devKey}`;
const line = '─'.repeat(78);

console.log(`\n${green(line)}`);
console.log(bold(`  The demo is running:  ${BASE}`));
console.log(green(line));
console.log(`\n  ${bold('One-click sign-in')} ${dim('(valid while this demo runs — open one per browser window,')}`);
console.log(`  ${dim('or a private window per member, to be several people at once)')}\n`);
for (const [user, label, rank] of ACCOUNTS) {
  console.log(`  ${label.padEnd(18)} ${dim(`rank ${String(rank).padStart(2)}`)}  ${signIn(user)}`);
}
console.log(`
  ${bold('Things to try')}
  • As Bo, Cleo, Dev… book tomorrow's 6pm slot; after the 4th booking the
    courts are grouped, after the 8th they split by rank.
  • As the admin: Admin → Members, Slots → Roster, Rates & fees, Club history.
  • Email is not sent in the demo: messages are written to ${bold('api/.local/mail/')}.
    Booking emails are queued until the cutoff job runs — run it any time
    from another terminal with:  ${bold('npm run tick')}
  • The README has a full step-by-step walkthrough.

  ${bold('Ctrl+C')} stops the server. MySQL keeps running; ${dim('docker compose stop mysql')} stops it.
  Run ${bold('npm run demo')} again to reset everything to the demo data.
${green(line)}
`);

relay(server.stdout, process.stdout);
relay(server.stderr, process.stderr);

if (openBrowser) openUrl(signIn('admin'));

// ---------- shutting down ----------

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\nStopping the server…');
  server.kill();
  setTimeout(() => process.exit(0), 1500).unref();
  server.once('exit', () => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
