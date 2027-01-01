/**
 * Pipeline throughput: how fast the real worker scores many users with AI (docs/operations/load-testing.md#pipeline-throughput).
 *
 *   pnpm load:pipeline --db /tmp/jobpilot-sim-XXXX/sim.sqlite --users 500 --latency 1500
 *   pnpm load:pipeline --database-url postgres://…/jobpilot_sim --users 500   # on PostgreSQL (load-database.ts)
 *
 * Works on a copy of the simulator database (the original is never written). The first --users simulated users are
 * made due for scoring; everyone else is not. A stand-in AI server (scripts/load/stand-in-model.ts) answers every
 * call after --latency ms, like a hosted model; --max-parallel makes it refuse calls beyond a provider-style limit.
 * Then the worker runs as in production until every chosen user is scored (then it is stopped); --processes N runs
 * N worker processes with only the ai role, like several worker-ai containers, and --once runs `pnpm worker --once`.
 * The report says how many users, AI calls and repeated (identical) AI calls per minute the workers managed, and the
 * peak number of AI calls in flight.
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { assertSimulatorDatabase } from './concurrent-lib.ts';
import { chooseSource, openLoadCopy } from './load-database.ts';
import { startStandInModel } from './stand-in-model.ts';

const { values } = parseArgs({ options: {
  db: { type: 'string' }, 'database-url': { type: 'string' }, users: { type: 'string', default: '200' }, latency: { type: 'string', default: '1500' },
  lanes: { type: 'string' }, 'ai-per-user': { type: 'string', default: '15' }, 'max-parallel': { type: 'string' },
  'max-minutes': { type: 'string', default: '9' }, processes: { type: 'string', default: '1' }, once: { type: 'boolean', default: false }, out: { type: 'string' }, env: { type: 'string', multiple: true }, help: { type: 'boolean', default: false },
} });
const usage = 'Usage: pnpm load:pipeline --db <simulator sim.sqlite> | --database-url <postgres://…> [--users 200] [--latency 1500] [--lanes N] [--ai-per-user 15] [--max-parallel N] [--max-minutes 9] [--processes 1] [--once] [--env NAME=value …] [--out result.json]';
if (values.help) { console.log(usage); process.exit(0); }
const source = chooseSource(values.db, values['database-url']);
if (typeof source === 'string') { console.error(`${usage}\n${source}`); process.exit(2); }
if (process.env.NODE_ENV === 'production') { console.error('Refusing to run with NODE_ENV=production.'); process.exit(2); }
const users = Number(values.users), latency = Number(values.latency), aiPerUser = Number(values['ai-per-user']), maxMinutes = Number(values['max-minutes']);
if (!Number.isInteger(users) || users < 1 || !(latency >= 0) || !Number.isInteger(aiPerUser) || !(maxMinutes > 0)) { console.error(usage); process.exit(2); }

// 1. A private copy, with only the chosen users due.
console.log('Copying the simulator database …');
const load = await openLoadCopy(source);
const db = load.database;
const emails = (await db.query<{ email: string }>('SELECT email FROM users')).map((row) => row.email);
try { assertSimulatorDatabase(emails, users); } catch (error) { console.error((error as Error).message); await load.close(); process.exit(2); }
// sim-N@sim.example: ordering by length, then text, is ordering by N on both databases.
const chosen = await db.query<{ id: string }>(`SELECT u.id FROM users u WHERE EXISTS (SELECT 1 FROM saved_searches s WHERE s.user_id = u.id AND s.active = 1)
  ORDER BY length(u.email), u.email LIMIT $1`, [users]);
await db.execute("UPDATE saved_searches SET last_run_at = '9999-01-01T00:00:00.000Z'");
for (let index = 0; index < chosen.length; index += 1000) {
  const batch = chosen.slice(index, index + 1000).map((row) => row.id);
  await db.execute(`UPDATE saved_searches SET last_run_at = NULL WHERE user_id IN (${batch.map((_, n) => `$${n + 1}`).join(', ')})`, batch);
}
console.log(`${load.kind === 'postgres' ? 'PostgreSQL' : 'SQLite'}: ${chosen.length} users due for scoring.`);
const startedAt = new Date().toISOString();

// 2. The stand-in model and the worker.
const model = await startStandInModel({ latencyMs: latency, ...(values['max-parallel'] ? { maxParallel: Number(values['max-parallel']) } : {}) });
const extra = Object.fromEntries((values.env ?? []).map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
const processes = Math.max(1, Number(values.processes));
const workerEnv = { ...process.env, NODE_ENV: 'development', ...load.env,
  JOBPILOT_LLM_PROVIDER: 'openai-compatible', JOBPILOT_LLM_BASE_URL: model.url, JOBPILOT_LLM_MODEL: 'stand-in', JOBPILOT_LLM_TIMEOUT_MS: '60000',
  JOBPILOT_LLM_DAILY_CALL_LIMIT: '10000000', JOBPILOT_LLM_DAILY_CALLS_PER_USER: '100000', JOBPILOT_AI_SCORES_PER_USER_PER_DAY: String(aiPerUser),
  ...(values.lanes ? { JOBPILOT_SCORING_CONCURRENCY: values.lanes } : {}), ...(processes > 1 ? { JOBPILOT_WORKER_ROLES: 'ai' } : {}), ...extra };
const workers = Array.from({ length: processes }, () => spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'apps/worker/src/main.ts', ...(values.once ? ['--once'] : [])], {
  stdio: ['ignore', 'ignore', 'inherit'], env: workerEnv }));
const exitedAll = Promise.all(workers.map((worker) => new Promise<number | null>((done) => worker.once('exit', (code) => done(code)))));
const exited = Promise.race(workers.map((worker) => new Promise<number | null>((done) => worker.once('exit', (code) => done(code)))));
const start = performance.now();
const doneCount = async () => (await db.queryOne<{ n: number }>('SELECT COUNT(DISTINCT user_id) AS n FROM saved_searches WHERE last_run_at >= $1 AND last_run_at < $2', [startedAt, '9999']))!.n;
const progress: Array<[seconds: number, users: number, calls: number]> = [];
let finished = false;
while (!finished) {
  const ended = await Promise.race([(values.once ? exitedAll : exited).then(() => true), delay(2_000).then(() => false)]);
  const seconds = (performance.now() - start) / 1000;
  const count = await doneCount();
  progress.push([Math.round(seconds), count, model.stats.calls]);
  // The worker runs as in production (continuously); it is stopped once every chosen user is scored.
  finished = ended || count >= chosen.length;
  if (ended && !values.once) throw new Error('A worker exited early; see its output above.');
  if (!finished && seconds > maxMinutes * 60) break;
}
for (const worker of workers) if (worker.exitCode === null) worker.kill('SIGTERM');
await exitedAll;
const seconds = (performance.now() - start) / 1000;
const scored = await doneCount();
await model.close();
await load.close();

// 3. Report.
const perMinute = (count: number) => Math.round(count / Math.max(1, seconds) * 60);
const summary = {
  database: load.kind, users: chosen.length, latencyMs: latency, aiPerUser, lanes: values.lanes ?? 'default', processes, once: values.once, seconds: Math.round(seconds), finished: scored >= chosen.length,
  usersScored: scored, usersPerMinute: perMinute(scored), aiCalls: model.stats.calls, aiCallsPerMinute: perMinute(model.stats.calls),
  repeatedCalls: model.stats.repeats, peakParallelCalls: model.stats.peakParallel, byPurpose: model.stats.byPurpose, progress,
  projected: { usersFor5000Hours: Number((5000 / Math.max(1, perMinute(scored)) / 60).toFixed(1)) },
};
console.log([
  `${summary.usersScored} of ${summary.users} users scored in ${summary.seconds} s${summary.finished ? '' : ' (stopped at --max-minutes)'}; stand-in model answers in ${latency} ms`,
  `Users: ${summary.usersPerMinute}/min. AI calls: ${summary.aiCalls} (${summary.aiCallsPerMinute}/min), ${summary.repeatedCalls} identical repeats, peak ${summary.peakParallelCalls} in flight.`,
  `At this rate, 5,000 users take ${summary.projected.usersFor5000Hours} h.`,
].join('\n'));
if (values.out) writeFileSync(values.out, JSON.stringify(summary, null, 2));
