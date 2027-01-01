/**
 * A sign-in surge: many simulated users log in at once (docs/operations/load-testing.md#sign-in-surge).
 *
 *   pnpm sim:users --users 5000 --jobs 10000 --keep
 *   pnpm load:signin --db /tmp/jobpilot-sim-XXXX/sim.sqlite --users 2000
 *   pnpm load:signin --db … --users 500 --same-ip        # everyone behind one address, like a mobile network (CGNAT)
 *   pnpm load:signin --database-url postgres://…/jobpilot_sim --users 2000   # the same on PostgreSQL (load-database.ts)
 *
 * Each user logs in once with their real simulator password, so every request runs the real password check. Logins
 * start over --ramp seconds. Meanwhile "bystanders" call /health every 100 ms: if the password check holds the API's
 * only thread, their wait shows it. Each user gets their own address through X-Forwarded-For (the API trusts it from
 * loopback, as behind Caddy), unless --same-ip. A "busy" answer (503) is retried after Retry-After with jitter, up to
 * 12 times (about a minute), as the sign-in page does (--no-retry to count the first answer only). Sessions and rate-limit counters it made are removed at the end.
 * It refuses any database whose users are not all simulator users.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { assertSimulatorDatabase, percentile } from './concurrent-lib.ts';
import { chooseSource, openLoadDatabase } from './load-database.ts';
import { fakeAddress, summarizeSurge, surgeTable, type SurgeSample } from './surge-lib.ts';

const { values } = parseArgs({ options: {
  db: { type: 'string' }, 'database-url': { type: 'string' }, users: { type: 'string', default: '1000' }, ramp: { type: 'string', default: '5' },
  port: { type: 'string', default: '3101' }, 'same-ip': { type: 'boolean', default: false }, out: { type: 'string' },
  bystanders: { type: 'string', default: '5' }, 'no-pin': { type: 'boolean', default: false }, 'no-retry': { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
} });
const usage = 'Usage: pnpm load:signin --db <simulator sim.sqlite> | --database-url <postgres://…> [--users 1000] [--ramp 5] [--same-ip] [--no-retry] [--no-pin] [--bystanders 5] [--port 3101] [--out result.json]';
if (values.help) { console.log(usage); process.exit(0); }
const source = chooseSource(values.db, values['database-url']);
if (typeof source === 'string') { console.error(`${usage}\n${source}`); process.exit(2); }
if (process.env.NODE_ENV === 'production') { console.error('Refusing to run with NODE_ENV=production.'); process.exit(2); }
const users = Number(values.users), ramp = Number(values.ramp), bystanders = Number(values.bystanders);
if (!Number.isInteger(users) || users < 1 || users > 50_000 || !(ramp >= 0 && ramp <= 600) || !Number.isInteger(bystanders) || bystanders < 0 || bystanders > 50) {
  console.error(`${usage}\n--users 1–50000, --ramp 0–600, --bystanders 0–50.`); process.exit(2);
}

const load = await openLoadDatabase(source);
const db = load.database;
const people = await db.query<{ email: string }>("SELECT email FROM users WHERE email LIKE 'sim-%@sim.example'");
const all = await db.query<{ email: string }>('SELECT email FROM users');
try { assertSimulatorDatabase(all.map((person) => person.email), users); } catch (error) { console.error((error as Error).message); await load.close(); process.exit(2); }
const chosen = people.map((person) => person.email).sort((a, b) => Number(a.slice(4, -12)) - Number(b.slice(4, -12))).slice(0, users);
const startedAt = new Date().toISOString();
const cleanUp = async () => {
  // Only what this run made: sessions created since it started, and the sign-in rate-limit counters.
  await db.execute("DELETE FROM sessions WHERE created_at >= $1 AND user_id IN (SELECT id FROM users WHERE email LIKE 'sim-%@sim.example')", [startedAt]);
  await db.execute("DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'login%' OR bucket_key LIKE 'login-email:%'");
};

let api: ChildProcess | undefined;
const base = `http://127.0.0.1:${values.port}`;
const stop = async () => {
  if (!api || api.exitCode !== null) return;
  const exited = new Promise((done) => api?.once('exit', done));
  api.kill('SIGTERM');
  if (await Promise.race([exited.then(() => true), delay(10_000).then(() => false)]) === false) { api.kill('SIGKILL'); await exited; }
};
process.once('SIGINT', () => { void stop().then(cleanUp).finally(() => process.exit(130)); });

try {
  await cleanUp();
  // --no-pin: the API may use every core (the generator then competes for CPU, so results are slightly pessimistic).
  const pin = !values['no-pin'] && process.platform === 'linux' && availableParallelism() >= 2 && spawnSync('taskset', ['-V']).status === 0;
  // The API gets every core but one: the password check can use several threads, as on a real server.
  const apiCores = pin ? `0-${Math.max(0, availableParallelism() - 2)}` : '';
  const args = [...(pin ? ['-c', apiCores, process.execPath] : []), '--experimental-strip-types', '--no-warnings', 'apps/api/src/server.ts'];
  api = spawn(pin ? 'taskset' : process.execPath, args, { stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, NODE_ENV: 'development', ENABLE_DEV_AUTH: 'false', ...load.env, PORT: values.port, HOST: '127.0.0.1',
      JOBPILOT_TRUST_PROXY: '1', JOBPILOT_METRICS_TOKEN: 'load-test-metrics-token-0123456789' } });
  if (pin) spawnSync('taskset', ['-cp', String(availableParallelism() - 1), String(process.pid)], { stdio: 'ignore' });
  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch { /* starting */ }
    if (attempt > 300 || api.exitCode !== null) throw new Error(`The API at ${base} did not answer /health.`);
    await delay(100);
  }
  console.log(`${load.kind === 'postgres' ? 'PostgreSQL. ' : 'SQLite. '}${pin ? `API on cores ${apiCores}, load generator on the last core.` : 'No CPU pinning: results are pessimistic.'} ${users} logins over ${ramp} s${values['same-ip'] ? ', all from one address' : ''} …`);

  const logins: SurgeSample[] = [];
  const health: number[] = [];
  let retries = 0;
  let running = true;
  const start = performance.now();
  const watchers = Array.from({ length: bystanders }, async () => {
    while (running) {
      const before = performance.now();
      try { await (await fetch(`${base}/health`, { signal: AbortSignal.timeout(60_000) })).arrayBuffer(); } catch { /* counted as slow */ }
      health.push(performance.now() - before);
      await delay(100);
    }
  });
  await Promise.all(chosen.map(async (email, index) => {
    await delay((index / users) * ramp * 1000);
    const number = Number(email.slice(4, -12));
    const before = performance.now();
    let status = 0;
    for (let attempt = 0; ; attempt++) {
      let wait = 3;
      try {
        const response = await fetch(`${base}/api/v1/auth/login`, {
          method: 'POST', signal: AbortSignal.timeout(120_000),
          headers: { 'content-type': 'application/json', origin: base, 'x-forwarded-for': values['same-ip'] ? '102.89.0.1' : fakeAddress(index) },
          body: JSON.stringify({ email, password: `simulated password ${number} long enough` }),
        });
        await response.arrayBuffer();
        status = response.status;
        wait = Number(response.headers.get('retry-after')) || 3;
      } catch { status = 0; }
      if (status !== 503 || values['no-retry'] || attempt >= 12) break;
      retries++;
      await delay(wait * 1000 * (1 + Math.random()));
    }
    logins.push([before - start, performance.now() - before, status]);
  }));
  const seconds = (performance.now() - start) / 1000;
  running = false;
  await Promise.all(watchers);

  const metrics = await (await fetch(`${base}/metrics`, { headers: { authorization: 'Bearer load-test-metrics-token-0123456789' } })).text().catch(() => '');
  const lagP99 = Number(/^jobpilot_nodejs_eventloop_lag_p99_seconds(?:{[^}]*})? (\S+)/m.exec(metrics)?.[1] ?? NaN);
  const lagMax = Number(/^jobpilot_nodejs_eventloop_lag_max_seconds(?:{[^}]*})? (\S+)/m.exec(metrics)?.[1] ?? NaN);
  const sorted = health.sort((a, b) => a - b);
  const summary = summarizeSurge(logins, seconds, { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), max: Math.round(sorted.at(-1) ?? 0), samples: sorted.length },
    { p99Ms: Math.round(lagP99 * 1000), maxMs: Math.round(lagMax * 1000) }, { users, ramp, sameIp: values['same-ip'], database: load.kind });
  console.log(`\n${surgeTable(summary)}\nBusy answers retried: ${retries}.`);
  if (values.out) writeFileSync(values.out, JSON.stringify(summary, null, 2));
} finally {
  await stop();
  await cleanUp();
  await load.close();
}
