import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { Heartbeats, LoopTracker, pingHeartbeatUrl, readHeartbeatUrl } from '../packages/observability/src/heartbeats.ts';
import { readThresholds, SystemStatus, type ModuleConfig } from '../packages/observability/src/status.ts';
import { heartbeatName, parseWorkerRoles, rolesOf } from '../packages/observability/src/worker-roles.ts';
import { ActivityRecorder, RetentionService } from '../packages/observability/src/retention.ts';
import { Metrics, metricsAuthorized, moduleOf, readMetricsToken } from '../packages/observability/src/metrics.ts';
import { redactEvent, tracesSampleRate } from '../packages/observability/src/errors.ts';
import { createLogger } from '../packages/observability/src/log.ts';
import { tracerFromEnv, tracesEndpoint } from '../packages/observability/src/traces.ts';
import { signUp, startApi } from './support/start-api.ts';

const config = (over: Partial<ModuleConfig> = {}): (() => ModuleConfig) => () => ({ ai: null, email: true, search: false, ...over });
const level = (report: Awaited<ReturnType<SystemStatus['report']>>, name: string) => report.components.find((component) => component.name === name)?.level;

test('heartbeat URLs: https, or http only to this machine or private network; pings never throw', async () => {
  assert.equal(readHeartbeatUrl('X', {}), undefined);
  assert.equal(readHeartbeatUrl('X', { X: 'https://hc-ping.com/abc' }), 'https://hc-ping.com/abc');
  assert.equal(readHeartbeatUrl('X', { X: 'http://uptime-kuma:3001/api/push/t?status=up' }), 'http://uptime-kuma:3001/api/push/t?status=up');
  assert.equal(readHeartbeatUrl('X', { X: 'http://192.168.1.5:3001/api/push/t' }), 'http://192.168.1.5:3001/api/push/t');
  assert.throws(() => readHeartbeatUrl('X', { X: 'http://example.com/ping' }), /https/);
  assert.throws(() => readHeartbeatUrl('X', { X: 'not a url' }), /must be a URL/);
  const calls: string[] = [];
  assert.equal(await pingHeartbeatUrl('https://hc-ping.com/abc', (async (url: string) => { calls.push(url); return new Response('OK'); }) as never), true);
  assert.equal(await pingHeartbeatUrl('https://hc-ping.com/abc', (async () => { throw new Error('offline'); }) as never), false);
  assert.equal(await pingHeartbeatUrl(undefined), false);
  assert.deepEqual(calls, ['https://hc-ping.com/abc']);
});

test('a loop that stops making progress is reported as stale', () => {
  const loops = new LoopTracker(60_000);
  loops.tick('scheduler', 1_000);
  loops.tick('browser', 50_000);
  assert.deepEqual(loops.snapshot(70_000).stale, ['scheduler']);
});

test('status: each module separately; silent processes are DOWN, stuck loops and old queues DEGRADED', async () => {
  const store = new SqliteStore(':memory:');
  let now = new Date('2026-12-07T12:00:00Z');
  const status = new SystemStatus(store, config({ ai: { configured: true, used: 200, limit: 200 } }), readThresholds({}), () => now);
  let report = await status.report();
  assert.equal(report.level, 'DOWN');
  assert.deepEqual([level(report, 'database'), level(report, 'worker'), level(report, 'collector'), level(report, 'backup'), level(report, 'ai'), level(report, 'email'), level(report, 'search')],
    ['OK', 'DOWN', 'DOWN', 'DEGRADED', 'DEGRADED', 'OK', 'OFF']);

  const beats = new Heartbeats(store, () => now);
  await beats.beat('worker', 'w1', now.toISOString(), { loops: {}, stale: [] });
  await beats.beat('collector', 'c1', now.toISOString(), {});
  await beats.beat('backup', 'b', now.toISOString(), {});
  report = await status.report();
  assert.deepEqual([level(report, 'worker'), level(report, 'collector'), level(report, 'backup')], ['OK', 'OK', 'OK']);

  await beats.beat('worker', 'w1', now.toISOString(), { loops: {}, stale: ['browser'] });
  report = await status.report();
  assert.equal(level(report, 'worker'), 'DEGRADED');
  assert.match(report.components.find((component) => component.name === 'worker')!.detail, /stuck: browser/);

  // A queued form fill waiting 20 minutes, and one whose worker lease ran out.
  const { userId, tenantId } = await new AuthService(store).register('q@example.com', 'correct horse battery staple');
  const session = randomUUID();
  await store.execute(`INSERT INTO instant_apply_sessions(id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
    VALUES($1,$2,$3,'https://jobs.example.com/1','jobs.example.com','1',$4,'EXTRACTED',$4,$4)`, [session, userId, tenantId, now.toISOString()]);
  const rehearsal = (status: string, created: string, lease: string | null) => store.execute(`INSERT INTO prefill_rehearsals(id,session_id,user_id,tenant_id,idempotency_key,form_url,adapter_id,mode,consent_scope,consented_at,status,attempts,lease_until,submitted,created_at,updated_at)
    VALUES($1,$2,$3,$4,$1,'https://jobs.example.com/apply','generic-rehearsal','REHEARSAL','PREFILL_REHEARSAL_NO_SUBMIT',$5,$6,0,$7,0,$5,$5)`, [randomUUID(), session, userId, tenantId, created, status, lease]);
  await rehearsal('QUEUED', '2026-12-07T11:40:00Z', null);
  await rehearsal('RUNNING', '2026-12-07T11:50:00Z', '2026-12-07T11:55:00Z');
  report = await status.report();
  const prefill = report.queues.find((queue) => queue.name === 'prefill')!;
  assert.deepEqual([prefill.ready, prefill.oldestReadySeconds, prefill.stuck], [1, 1200, 1]);
  assert.equal(level(report, 'queue:prefill'), 'DEGRADED');
  assert.match(report.components.find((component) => component.name === 'queue:prefill')!.detail, /1 stuck, oldest waiting 20 min/);

  now = new Date('2026-12-07T12:05:00Z'); // 5 minutes without a worker heartbeat
  report = await status.report();
  assert.equal(level(report, 'worker'), 'DOWN');
  assert.ok(!JSON.stringify(report).includes('jobs.example.com'), 'no URLs in the status report');
});

test('alert thresholds left unset are minutes, like the set ones', () => {
  assert.deepEqual(readThresholds({}), readThresholds({ JOBPILOT_ALERT_WORKER_STALE_MINUTES: '3', JOBPILOT_ALERT_COLLECTOR_STALE_MINUTES: '45',
    JOBPILOT_ALERT_QUEUE_AGE_MINUTES: '15', JOBPILOT_ALERT_BACKUP_STALE_MINUTES: String(26 * 60) }));
  assert.equal(readThresholds({}).workerStaleSeconds, 180);
});

test('worker roles: all by default, a checked list otherwise, and a heartbeat name per set of roles', () => {
  assert.deepEqual(parseWorkerRoles(undefined), ['pages', 'ai', 'browser', 'scheduler']);
  assert.deepEqual(parseWorkerRoles(' ALL '), ['pages', 'ai', 'browser', 'scheduler']);
  assert.deepEqual(parseWorkerRoles('scheduler, pages'), ['pages', 'scheduler'], 'fixed order, so the name does not depend on how it was written');
  assert.throws(() => parseWorkerRoles('ai,gpu'), /unknown role gpu/);
  assert.equal(heartbeatName(parseWorkerRoles('all')), 'worker');
  assert.equal(heartbeatName(parseWorkerRoles('scheduler,pages')), 'worker:pages+scheduler');
  assert.deepEqual(rolesOf('worker:pages+scheduler'), ['pages', 'scheduler']);
  assert.deepEqual(rolesOf('worker'), ['pages', 'ai', 'browser', 'scheduler']);
  assert.equal(rolesOf('collector'), null);
});

test('status with the worker split by role: every role must be live; a leftover heartbeat does not count', async () => {
  const store = new SqliteStore(':memory:');
  let now = new Date('2027-01-01T12:00:00Z');
  const status = new SystemStatus(store, config(), readThresholds({}), () => now);
  const beats = new Heartbeats(store, () => now);
  const worker = () => status.report().then((report) => report.components.find((component) => component.name === 'worker')!);
  // Before the split: one process ran everything. It stopped an hour ago; its row stays.
  now = new Date('2027-01-01T11:00:00Z');
  await beats.beat('worker', 'old', now.toISOString(), { stale: [] });
  now = new Date('2027-01-01T12:00:00Z');
  await beats.beat('worker:pages+scheduler', 'w1', now.toISOString(), { stale: [] });
  await beats.beat('worker:ai', 'w2', now.toISOString(), { stale: [] });
  let report = await worker();
  assert.equal(report.level, 'DOWN');
  assert.equal(report.detail, 'No live worker runs: browser.');
  await beats.beat('worker:browser', 'w3', now.toISOString(), { stale: ['browser'] });
  report = await worker();
  assert.equal(report.level, 'DEGRADED', 'every role is live; one loop is stuck');
  assert.match(report.detail, /stuck: browser/);
  await beats.beat('worker:browser', 'w3', now.toISOString(), { stale: [] });
  report = await worker();
  assert.equal(report.level, 'OK', 'the old all-roles heartbeat no longer matters');
  assert.match(report.detail, /^3 processes \(worker:ai, worker:browser, worker:pages\+scheduler\)/);
  // Metrics: one "worker" series, the age of the least recently covered role; no series per process.
  now = new Date('2027-01-01T12:02:00Z');
  await beats.beat('worker:ai', 'w2', now.toISOString(), { stale: [] });
  const metrics = (await new Metrics({ status, retention: new RetentionService(store), service: "api" }).render()).body;
  assert.match(metrics, /jobpilot_heartbeat_age_seconds\{[^}]*process="worker"[^}]*\} 120/);
  assert.doesNotMatch(metrics, /process="worker:/);
  now = new Date('2027-01-01T12:04:00Z'); // browser and pages+scheduler silent for 4 minutes
  report = await worker();
  assert.equal(report.level, 'DOWN');
  assert.equal(report.detail, 'No live worker runs: pages, browser, scheduler.');
});

test('retention: weekly cohorts from what users did; admins and automatic pipeline work do not count', async () => {
  const store = new SqliteStore(':memory:');
  const auth = new AuthService(store);
  const user = async (email: string, created: string, role = 'USER') => {
    const { userId, tenantId } = await auth.register(email, 'correct horse battery staple');
    await store.execute('UPDATE users SET created_at = $1, role = $2 WHERE id = $3', [created, role, userId]);
    await store.execute('DELETE FROM user_activity_days WHERE user_id = $1', [userId]);
    return { userId, tenantId };
  };
  const day = (userId: string, at: string) => store.execute('INSERT INTO user_activity_days (user_id, day) VALUES ($1, $2) ON CONFLICT DO NOTHING', [userId, at]);
  // Cohort week of Mon 2026-11-16: Ada returns in week 1 and 2, Ben never returns.
  const ada = await user('ada@example.com', '2026-11-16T09:00:00Z');
  const ben = await user('ben@example.com', '2026-11-17T09:00:00Z');
  const admin = await user('ops@example.com', '2026-11-16T09:00:00Z', 'ADMIN');
  await day(ada.userId, '2026-11-24'); await day(ada.userId, '2026-12-01'); await day(admin.userId, '2026-12-07');
  // Ben's application was prepared by the pipeline on its own: not Ben being active.
  const auto = randomUUID();
  await store.execute(`INSERT INTO instant_apply_sessions(id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
    VALUES($1,$2,$3,'https://x.example/1','x.example','1',$4,'EXTRACTED',$4,$4)`, [auto, ben.userId, ben.tenantId, '2026-11-25T10:00:00Z']);
  const job = randomUUID();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('s','S','https://x.example/f','Public API','https://x.example/t',$1,'S','["x.example"]',1,$1,$1)`, ['2026-11-01T00:00:00Z']);
  await store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank)
    VALUES ($1,'s',$1,'T','C','L','REMOTE','','https://x.example/a','https://x.example/j',$2,$2,$2,$1,$1,0)`, [job, '2026-11-20T00:00:00Z']);
  await store.execute(`INSERT INTO application_queue (id,user_id,tenant_id,job_id,status,score,session_id,created_at,updated_at,prepared_by)
    VALUES ($1,$2,$3,$4,'READY',8,$5,$6,$6,'PIPELINE')`, [randomUUID(), ben.userId, ben.tenantId, job, auto, '2026-11-25T10:00:00Z']);
  // Cara signed up this week and was active today.
  const cara = await user('cara@example.com', '2026-12-07T08:00:00Z');
  await day(cara.userId, '2026-12-07');

  const report = await new RetentionService(store, () => new Date('2026-12-07T18:00:00Z')).report(4);
  assert.equal(report.totalUsers, 3, 'the admin is left out');
  assert.deepEqual(report.active, { day: 1, week: 2, month: 2, stickiness: 0.5 });
  assert.deepEqual(report.cohorts.map((cohort) => [cohort.week, cohort.users]), [['2026-11-16', 2], ['2026-11-23', 0], ['2026-11-30', 0], ['2026-12-07', 1]]);
  // Week 1 (days 7-13 after signup): Ada yes (11-24), Ben no (his pipeline activity does not count).
  // Week 2: Ada yes; Ben's week 2 includes today, which is not over yet, so he is not counted.
  assert.deepEqual(report.cohorts[0].retained, [0.5, 1, null]);
  assert.deepEqual(report.average, [0.5, 1, null]);
  assert.ok(!JSON.stringify(report).includes('@'), 'no emails or ids in the report');
});

test('activity is written once per user per day', async () => {
  const store = new SqliteStore(':memory:');
  const { userId } = await new AuthService(store).register('a@example.com', 'correct horse battery staple');
  await store.execute('DELETE FROM user_activity_days');
  let now = new Date('2026-12-07T10:00:00Z');
  const recorder = new ActivityRecorder(store, () => now);
  await recorder.touch(userId); await recorder.touch(userId);
  now = new Date('2026-12-08T10:00:00Z');
  await recorder.touch(userId);
  assert.deepEqual((await store.query<{ day: string }>('SELECT day FROM user_activity_days ORDER BY day')).map((row) => row.day), ['2026-12-07', '2026-12-08']);
});

test('metrics: modules from paths, token checks, and every gauge rendered', async () => {
  assert.deepEqual(['/api/v1/jobs', '/api/v1/instant-apply/sessions/abc/outreach/draft', '/api/v1/instant-apply/sessions/abc/prefill-rehearsals', '/api/v1/search-chats/x',
    '/api/v1/saved-searches', '/jobs/chat', '/health', '/wp-login.php'].map(moduleOf), ['jobs', 'warm_intro', 'prefill', 'search_chat', 'recommendations', 'pages', 'health', 'other']);
  const token = 'a'.repeat(40);
  assert.equal(metricsAuthorized(`Bearer ${token}`, token), true);
  assert.equal(metricsAuthorized(`Bearer ${'b'.repeat(40)}`, token), false);
  assert.equal(metricsAuthorized(`Bearer ${token}`, undefined), false, 'no token configured: off');
  assert.throws(() => readMetricsToken({ JOBPILOT_METRICS_TOKEN: 'short' }), /32 characters/);

  const store = new SqliteStore(':memory:');
  const metrics = new Metrics({ status: new SystemStatus(store, config()), retention: new RetentionService(store), service: 'api' });
  metrics.observe('/api/v1/jobs', 'GET', 200, 0.12);
  metrics.observe('/api/v1/jobs', 'GET', 503, 0.5);
  metrics.error('jobs');
  const { body, contentType } = await metrics.render();
  assert.match(contentType, /text\/plain/);
  for (const line of ['jobpilot_http_requests_total{module="jobs",method="GET",status="2xx",service="api"} 1',
    'jobpilot_http_requests_total{module="jobs",method="GET",status="5xx",service="api"} 1',
    'jobpilot_component_status{component="worker",service="api"} 2', 'jobpilot_component_status{component="search",service="api"} 0',
    'jobpilot_component_enabled{component="search",service="api"} 0', 'jobpilot_queue_stuck{queue="intake",service="api"} 0',
    'jobpilot_users_active{window="7d",service="api"} 0', 'jobpilot_unhandled_errors_total{module="jobs",service="api"} 1']) {
    assert.ok(body.includes(line), `missing: ${line}`);
  }
  assert.ok(body.includes('jobpilot_process_resident_memory_bytes'), 'process metrics');
});

test('error reports carry no request, user or message unless asked', () => {
  const event = { message: 'Failed for ada@example.com', request: { url: 'https://x' }, user: { id: 'u1' }, exception: { values: [{ type: 'TypeError', value: 'cannot read https://jobs.example.com/secret' }] } };
  assert.deepEqual(redactEvent(event), { message: 'redacted', exception: { values: [{ type: 'TypeError', value: 'TypeError' }] } });
  assert.equal(redactEvent(event, true).exception?.values?.[0].value, 'cannot read https://jobs.example.com/secret');
  assert.equal(event.request.url, 'https://x', 'the original is not changed');
});

test('log lines have the worker shape: level name, ISO time, service, event, fields', () => {
  const lines: string[] = [];
  const logger = createLogger('api', {}, { write: (line: string) => { lines.push(line); } });
  logger.child({ requestId: 'r-1' }).warn({ status: 500 }, 'Unhandled API error');
  logger.debug('hidden below the default level');
  assert.equal(lines.length, 1);
  const line = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(line), ['level', 'at', 'service', 'requestId', 'status', 'event']);
  assert.equal(line.level, 'warn');
  assert.equal(line.event, 'Unhandled API error');
  assert.ok(!Number.isNaN(Date.parse(line.at as string)));
});

test('traces: off without an endpoint, one OTLP span per request named without the URL', async () => {
  assert.equal(tracesEndpoint({}), null);
  assert.equal(tracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://tempo:4318/' })?.href, 'http://tempo:4318/v1/traces');
  for (const bad of ['tempo:4318x', 'ftp://tempo']) assert.throws(() => tracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: bad }));

  const sent: Array<{ url: string; body: string }> = [];
  const send = (async (url: URL, init: RequestInit) => { sent.push({ url: url.href, body: init.body as string }); return new Response(null, { status: 200 }); }) as typeof fetch;
  const tracer = tracerFromEnv('api', { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://tempo:4318' }, send);
  const requestId = '0f8fad5b-d9cb-469f-a165-70867728950e';
  tracer.start('GET jobs', requestId)({ status: 200 });
  tracer.start('POST auth', '11111111-2222-4333-8444-555555555555')({ status: 503 });
  tracer.start('extract')({ failed: true });
  tracer.start('score'); // never ended: an idle poll, not sent
  await tracer.flush();
  await tracer.flush(); // nothing buffered: no second request
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.url, 'http://tempo:4318/v1/traces');
  const spans = JSON.parse(sent[0]!.body).resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length, 3);
  assert.equal(spans[0].traceId, requestId.replaceAll('-', ''));
  assert.match(spans[0].spanId, /^[0-9a-f]{16}$/);
  assert.equal(spans[0].name, 'GET jobs');
  assert.ok(BigInt(spans[0].endTimeUnixNano) >= BigInt(spans[0].startTimeUnixNano));
  assert.deepEqual(spans.map((span: { status: { code: number } }) => span.status.code), [1, 2, 2], 'a 5xx or a failed task is an error span');
  assert.match(spans[2].traceId, /^[0-9a-f]{32}$/, 'worker tasks get a random trace ID');
  assert.deepEqual(spans[2].attributes, [], 'no status or request ID on worker spans');
  assert.doesNotMatch(sent[0]!.body, /\/api\/|http:\/\/(?!tempo)/, 'no paths or URLs in the spans');
});

test('trace sample rate is off by default and must be 0 to 1', () => {
  assert.equal(tracesSampleRate({}), 0);
  assert.equal(tracesSampleRate({ SENTRY_TRACES_SAMPLE_RATE: '0.25' }), 0.25);
  for (const bad of ['2', '-1', 'abc']) assert.throws(() => tracesSampleRate({ SENTRY_TRACES_SAMPLE_RATE: bad }));
});

test('API: /metrics only with the token, admin status and retention only for admins, activity recorded', async (t) => {
  const token = 'm'.repeat(48);
  const api = await startApi({ JOBPILOT_METRICS_TOKEN: token, JOBPILOT_ADMIN_TOKEN: 'admin-token-for-tests-0123456789' });
  t.after(() => api.stop());
  assert.equal((await fetch(`${api.base}/metrics`)).status, 401);
  assert.equal((await fetch(`${api.base}/metrics`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  const cookie = await signUp(api.base, 'metrics@example.com');
  await fetch(`${api.base}/api/v1/jobs`, { headers: { cookie } });
  const scraped = await fetch(`${api.base}/metrics`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(scraped.status, 200);
  const body = await scraped.text();
  assert.match(body, /jobpilot_http_requests_total\{module="jobs",method="GET",status="2xx",service="api"\} 1/);
  assert.match(body, /jobpilot_users_active\{window="1d",service="api"\} 1/, 'the signed-in request counted as activity');

  assert.equal((await fetch(`${api.base}/api/v1/admin/status`, { headers: { cookie } })).status, 403);
  // The admin token works together with a signed-in session (routes/guards.ts).
  const admin = { cookie, 'x-admin-token': 'admin-token-for-tests-0123456789' };
  const status = await fetch(`${api.base}/api/v1/admin/status`, { headers: admin });
  assert.equal(status.status, 503, 'the worker and collector are not running in this test');
  const report = (await status.json()).data;
  assert.deepEqual(report.components.slice(0, 3).map((component: { name: string; level: string }) => [component.name, component.level]), [['database', 'OK'], ['worker', 'DOWN'], ['collector', 'DOWN']]);
  const retention = await fetch(`${api.base}/api/v1/admin/retention?weeks=4`, { headers: admin });
  assert.equal((await retention.json()).data.totalUsers, 1);

  const off = await startApi({});
  t.after(() => off.stop());
  assert.equal((await fetch(`${off.base}/metrics`, { headers: { authorization: `Bearer ${token}` } })).status, 404, 'no token configured: /metrics does not exist');
});

test('no log line in the app passes an error message (it can carry an address, a URL or a provider reply)', () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(path); continue; }
      if (!path.endsWith('.ts') || path.includes('/admin-cli/')) continue; // the admin CLI prints to its own operator's terminal
      readFileSync(path, 'utf8').split('\n').forEach((line, index) => {
        if (/\b(logger|log|console)\.(error|warn|info|debug|log)\(.*\.message\b/.test(line)) offenders.push(`${path}:${index + 1}`);
      });
    }
  };
  walk('apps'); walk('packages');
  assert.deepEqual(offenders, [], 'log the error type (error.name) instead');
});
