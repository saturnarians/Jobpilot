/**
 * How the API holds up when many signed-in users browse at once (docs/operations/load-testing.md).
 *
 *   pnpm sim:users --users 5000 --jobs 10000 --keep          # prints the path of a simulator database
 *   pnpm load:users --db /tmp/jobpilot-sim-XXXX/sim.sqlite --users 5000 --seconds 90
 *
 * It signs every simulated user in by writing a session for them (no 5,000 password logins), starts the API on that
 * database (on CPU core 0 when taskset is available, so the load generator here does not steal its time), then each
 * user sends the k6-browse.js request mix with 0.5–2.5 s of "reading" between requests. Sessions it made are removed
 * at the end. It refuses any database whose users are not all simulator users, so it can never touch real data.
 *
 * --base URL tests a server you started yourself on the same --db. --out FILE also writes the JSON summary.
 * --max-error-rate 0.01 makes it exit 1 above that share of failed requests (for CI).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { assertSimulatorDatabase, pickRequest, summarize, toTable, type Sample } from './concurrent-lib.ts';

const { values } = parseArgs({ options: {
  db: { type: 'string' }, users: { type: 'string', default: '500' }, seconds: { type: 'string', default: '60' },
  port: { type: 'string', default: '3100' }, base: { type: 'string' }, out: { type: 'string' },
  'think-min': { type: 'string', default: '0.5' }, 'think-max': { type: 'string', default: '2.5' },
  'max-error-rate': { type: 'string' }, help: { type: 'boolean', default: false },
} });
const usage = 'Usage: pnpm load:users --db <simulator sim.sqlite> [--users 500] [--seconds 60] [--port 3100 | --base URL] [--think-min 0.5] [--think-max 2.5] [--out result.json] [--max-error-rate 0.01]';
if (values.help) { console.log(usage); process.exit(0); }
if (!values.db || !existsSync(values.db)) { console.error(`${usage}\nMake a database first: pnpm sim:users --users 5000 --jobs 10000 --keep`); process.exit(2); }
if (process.env.NODE_ENV === 'production') { console.error('Refusing to run with NODE_ENV=production.'); process.exit(2); }

const users = Number(values.users), seconds = Number(values.seconds);
const thinkMin = Number(values['think-min']) * 1000, thinkMax = Number(values['think-max']) * 1000;
if (!Number.isInteger(users) || users < 1 || users > 50_000 || !Number.isFinite(seconds) || seconds < 10 || seconds > 3600 || !(thinkMin >= 0 && thinkMax >= thinkMin)) {
  console.error(`${usage}\n--users 1–50000, --seconds 10–3600, think-min ≤ think-max.`); process.exit(2);
}
const dbPath = resolve(values.db);

// 1. Sign the simulated users in: one session each, stored the way AuthService stores them (sha-256 of the token).
const db = new Database(dbPath);
// The API writes to the same file; wait for its lock instead of failing (it may still be busy when the test ends).
db.pragma('busy_timeout = 15000');
const people = db.prepare('SELECT id, tenant_id AS tenantId, email FROM users ORDER BY email').all() as Array<{ id: string; tenantId: string; email: string }>;
try { assertSimulatorDatabase(people.map((person) => person.email), users); } catch (error) { console.error((error as Error).message); process.exit(2); }
const now = new Date(), expires = new Date(now.getTime() + 2 * 60 * 60_000);
const insert = db.prepare('INSERT INTO sessions (token_hash, user_id, tenant_id, expires_at, created_at, authenticated_at) VALUES (?, ?, ?, ?, ?, ?)');
const cookies: string[] = [], hashes: string[] = [];
db.transaction(() => {
  for (const person of people.slice(0, users)) {
    const token = randomBytes(32).toString('base64url');
    const hash = createHash('sha256').update(token).digest('hex');
    insert.run(hash, person.id, person.tenantId, expires.toISOString(), now.toISOString(), now.toISOString());
    cookies.push(`jobpilot_session=${token}`); hashes.push(hash);
  }
})();
const removeSessions = () => {
  const remove = db.prepare('DELETE FROM sessions WHERE token_hash = ?');
  db.transaction(() => { for (const hash of hashes) remove.run(hash); })();
};

// 2. Start the API on this database, unless --base points at one you started.
let api: ChildProcess | undefined;
const base = values.base ?? `http://127.0.0.1:${values.port}`;
const stop = async () => {
  if (!api || api.exitCode !== null) return;
  const exited = new Promise((done) => api?.once('exit', done));
  api.kill('SIGTERM');
  // An overloaded API can take a moment to finish what it is doing; then stop it hard.
  if (await Promise.race([exited.then(() => true), delay(10_000).then(() => false)]) === false) { api.kill('SIGKILL'); await exited; }
};
process.once('SIGINT', () => { void stop().finally(() => { removeSessions(); process.exit(130); }); });
try {
  if (!values.base) {
    const pin = process.platform === 'linux' && availableParallelism() >= 2 && spawnSync('taskset', ['-V']).status === 0;
    const command = pin ? 'taskset' : process.execPath;
    const args = [...(pin ? ['-c', '0', process.execPath] : []), '--experimental-strip-types', '--no-warnings', 'apps/api/src/server.ts'];
    api = spawn(command, args, { stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, NODE_ENV: 'development', ENABLE_DEV_AUTH: 'false', JOBPILOT_DB_PATH: dbPath, PORT: values.port, HOST: '127.0.0.1' } });
    // This generator moves to the other cores, so the two do not compete for CPU.
    if (pin) spawnSync('taskset', ['-cp', `1-${availableParallelism() - 1}`, String(process.pid)], { stdio: 'ignore' });
    console.log(pin ? 'API on CPU core 0, load generator on the other cores.' : 'API started without CPU pinning: the generator shares CPU with it, so results are pessimistic.');
  }
  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch { /* starting */ }
    if (attempt > 100 || (api && api.exitCode !== null)) throw new Error(`The API at ${base} did not answer /health.`);
    await delay(100);
  }

  // 3. Every user browses: one request, a pause to "read", again, until the time is up. Users join over a ramp.
  console.log(`Running ${users} users for ${seconds} s against ${base} …`);
  const samples: Sample[] = [];
  const start = performance.now(), end = start + seconds * 1000;
  const rampMs = Math.min(30_000, seconds * 250);
  await Promise.all(cookies.map(async (cookie, index) => {
    await delay((index / users) * rampMs);
    while (performance.now() < end) {
      const { kind, path } = pickRequest(Math.random());
      const before = performance.now();
      let status = 0;
      try {
        const response = await fetch(base + path, { headers: { cookie }, signal: AbortSignal.timeout(30_000) });
        await response.arrayBuffer();
        status = response.status;
      } catch { status = 0; }
      samples.push([before - start, kind, performance.now() - before, status]);
      await delay(thinkMin + Math.random() * (thinkMax - thinkMin));
    }
  }));

  // 4. Report.
  const summary = summarize(samples, users, seconds, rampMs / 1000);
  console.log(`\n${toTable(summary)}`);
  if (values.out) writeFileSync(values.out, JSON.stringify(summary, null, 2));
  const limit = values['max-error-rate'] === undefined ? null : Number(values['max-error-rate']);
  if (limit !== null && summary.overall.errorRate > limit) process.exitCode = 1;
} finally {
  await stop();
  removeSessions();
  db.close();
}
