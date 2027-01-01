/**
 * Starts the real API process on a free port with a fresh database, for integration tests: a new SQLite file, or
 * with JOBPILOT_TEST_POSTGRES set, a new PostgreSQL database (test-postgres.ts). `database()` opens that same
 * database, so a test can look at what the API stored whichever one it is.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openDatabase } from '../../packages/persistence/src/open-database.ts';
import { freshTestDatabase, testPostgresUrl } from './test-postgres.ts';

export async function startApi(env: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-api-'));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const base = `http://127.0.0.1:${port}`;
  const postgresDatabase = testPostgresUrl() && !env.JOBPILOT_DB_PATH ? await freshTestDatabase() : null;
  let stderr = '';
  const child: ChildProcess = spawn(process.execPath, ['--experimental-strip-types', 'apps/api/src/server.ts'], {
    cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, NODE_ENV: 'test', ENABLE_DEV_AUTH: 'false', PORT: String(port), JOBPILOT_DB_PATH: join(directory, 'jobpilot.sqlite'),
      CV_STORAGE_DIR: join(directory, 'cvs'), JOBPILOT_DISABLE_INSTANT_APPLY_WORKER: '1',
      ...(postgresDatabase ? { DATABASE_URL: postgresDatabase.url, JOBPILOT_DB_POOL_SIZE: '4' } : { DATABASE_URL: '', JOBPILOT_DATABASE: 'sqlite' }), ...env },
  });
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  for (let attempt = 0; attempt < 80; attempt++) {
    if (child.exitCode !== null) throw new Error(`API exited early. ${stderr}`);
    try { if ((await fetch(`${base}/health`)).status === 200) break; } catch { /* starting */ }
    await delay(100);
  }
  const dbPath = env.JOBPILOT_DB_PATH ?? join(directory, 'jobpilot.sqlite');
  const dbEnv = postgresDatabase ? { DATABASE_URL: postgresDatabase.url, JOBPILOT_DB_POOL_SIZE: '2' } : { DATABASE_URL: '', JOBPILOT_DATABASE: 'sqlite' };
  return {
    base, dbPath, postgres: postgresDatabase !== null,
    /** The environment a helper process (collector, worker) needs to use this test's database. */
    dbEnv: { ...dbEnv, JOBPILOT_DB_PATH: dbPath },
    /** The same database the API uses, for looking at what it stored. Close it when done. */
    database: () => openDatabase({ ...process.env, NODE_ENV: 'test', ...dbEnv }, dbPath),
    stop: () => {
      child.kill('SIGTERM');
      if (postgresDatabase) void new Promise((done) => child.once('exit', done)).then(() => postgresDatabase.drop()).catch(() => undefined);
    },
  };
}

/** Registers, verifies and signs in a password user through the public API; returns the session cookie pair. */
export async function signUp(base: string, email: string): Promise<string> {
  const json = { 'content-type': 'application/json', origin: base };
  const registered = await (await fetch(`${base}/api/v1/auth/register`, { method: 'POST', headers: json, body: JSON.stringify({ email, password: 'correct horse battery staple' }) })).json();
  await fetch(`${base}/api/v1/auth/verify-email`, { method: 'POST', headers: json, body: JSON.stringify({ token: registered.data.developmentVerificationToken }) });
  const login = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: json, body: JSON.stringify({ email, password: 'correct horse battery staple' }) });
  const cookie = login.headers.getSetCookie().map((value) => value.split(';')[0]!).find((pair) => pair.startsWith('jobpilot_session='));
  if (!cookie) throw new Error(`Sign-in failed with ${login.status}.`);
  return cookie;
}
