/**
 * Prometheus metrics (docs/operations/monitoring.md), using prom-client. Served by the API at /metrics, only with
 * the bearer token in JOBPILOT_METRICS_TOKEN (and never through Caddy). Labels are fixed, low-cardinality names:
 * modules, components, queues; never paths with ids, users or URLs.
 */
import { timingSafeEqual } from 'node:crypto';
import client from 'prom-client';
import type { RetentionReport, RetentionService } from './retention.ts';
import type { MatchReport, MatchStatsService } from './matches.ts';
import type { StatusReport, SystemStatus } from './status.ts';

/** Which module a request belongs to, from its path. Anything unknown is "other". */
const MODULES: Array<[RegExp, string]> = [
  [/^\/api\/v1\/instant-apply\/sessions\/[^/]+\/outreach/, 'warm_intro'],
  [/^\/api\/v1\/instant-apply\/sessions\/[^/]+\/prefill/, 'prefill'],
  [/^\/api\/v1\/instant-apply/, 'instant_apply'],
  [/^\/api\/v1\/(search-chats|search-memory)/, 'search_chat'],
  [/^\/api\/v1\/(saved-searches|recommendations|queue|pipeline|agents)/, 'recommendations'],
  [/^\/api\/v1\/jobs/, 'jobs'],
  [/^\/api\/v1\/(auth|session|extension)|^\/(login|signup|verify-email|reset-password|auth|extension)/, 'auth'],
  [/^\/api\/v1\/(resumes?|cv|candidate-profiles|profile)/, 'profile'],
  [/^\/api\/v1\/(billing|webhooks\/paystack)/, 'billing'],
  [/^\/api\/v1\/account/, 'account'],
  [/^\/api\/v1\/admin/, 'admin'],
  [/^\/api\/v1\/(applications|outcomes|materials|generated)/, 'applications'],
  [/^\/(health|ready|metrics)$/, 'health'],
  [/^\/assets\//, 'assets'],
  [/^\/(jobs|dashboard|resume|account|launch|instant-apply)/, 'pages'],
];
export function moduleOf(path: string): string {
  for (const [pattern, name] of MODULES) if (pattern.test(path)) return name;
  return 'other';
}

const LEVEL = { OK: 0, OFF: 0, DEGRADED: 1, DOWN: 2 } as const;

export class Metrics {
  readonly registry = new client.Registry();
  private readonly requests: client.Counter<'module' | 'method' | 'status'>;
  private readonly duration: client.Histogram<'module'>;
  private readonly errors: client.Counter<'module'>;
  private statusCache: { at: number; value: Promise<StatusReport> } | null = null;
  private retentionCache: { at: number; value: Promise<RetentionReport> } | null = null;
  private matchCache: { at: number; value: Promise<MatchReport> } | null = null;

  constructor(sources: { status: SystemStatus; retention: RetentionService; matches?: MatchStatsService; service: string }) {
    this.registry.setDefaultLabels({ service: sources.service });
    client.collectDefaultMetrics({ register: this.registry, prefix: 'jobpilot_' });
    this.requests = new client.Counter({ name: 'jobpilot_http_requests_total', help: 'HTTP requests by module, method and status class.', labelNames: ['module', 'method', 'status'], registers: [this.registry] });
    this.duration = new client.Histogram({ name: 'jobpilot_http_request_duration_seconds', help: 'HTTP request duration by module.', labelNames: ['module'],
      buckets: [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30], registers: [this.registry] });
    this.errors = new client.Counter({ name: 'jobpilot_unhandled_errors_total', help: 'Unhandled errors (HTTP 500s and worker failures) by module.', labelNames: ['module'], registers: [this.registry] });

    // Read at scrape time from the database. Cached briefly so several scrapers don't repeat the queries.
    const status = () => {
      if (!this.statusCache || Date.now() - this.statusCache.at > 15_000) this.statusCache = { at: Date.now(), value: sources.status.report() };
      return this.statusCache.value;
    };
    const retention = () => {
      if (!this.retentionCache || Date.now() - this.retentionCache.at > 300_000) this.retentionCache = { at: Date.now(), value: sources.retention.report(8) };
      return this.retentionCache.value;
    };
    const matches = sources.matches;
    const matchReport = () => {
      if (!this.matchCache || Date.now() - this.matchCache.at > 300_000) this.matchCache = { at: Date.now(), value: matches!.report(7) };
      return this.matchCache.value;
    };
    const gauge = (name: string, help: string, labelNames: string[], collect: (g: client.Gauge<string>) => Promise<void>) =>
      new client.Gauge({ name, help, labelNames, registers: [this.registry], async collect() { this.reset(); await collect(this); } });

    gauge('jobpilot_component_status', 'Per module: 0 OK or off, 1 degraded, 2 down.', ['component'], async (g) => {
      for (const component of (await status()).components) g.set({ component: component.name }, LEVEL[component.level]);
    });
    gauge('jobpilot_component_enabled', 'Per module: 1 when configured, 0 when switched off.', ['component'], async (g) => {
      for (const component of (await status()).components) g.set({ component: component.name }, component.level === 'OFF' ? 0 : 1);
    });
    gauge('jobpilot_heartbeat_age_seconds', 'Seconds since each background process last reported.', ['process'], async (g) => {
      const report = await status();
      // Workers split by role report as one "worker": the age of the least recently covered role (status.ts).
      for (const beat of report.heartbeats) if (beat.service !== 'worker' && !beat.service.startsWith('worker:')) g.set({ process: beat.service }, Math.max(0, (Date.parse(report.checkedAt) - Date.parse(beat.lastSeenAt)) / 1000));
      const worker = report.components.find((component) => component.name === 'worker');
      if (typeof worker?.facts.ageSeconds === 'number') g.set({ process: 'worker' }, worker.facts.ageSeconds);
      else if (report.heartbeats.some((beat) => beat.service.startsWith('worker'))) g.set({ process: 'worker' }, 1e9); // a role no process has ever run
    });
    gauge('jobpilot_worker_stale_loops', 'Worker loops that have not made progress recently.', [], async (g) => {
      const worker = (await status()).components.find((component) => component.name === 'worker');
      g.set(Number(worker?.facts.staleLoops ?? 0));
    });
    const queue = (name: string, help: string, key: 'ready' | 'oldestReadySeconds' | 'running' | 'stuck' | 'failed24h') =>
      gauge(name, help, ['queue'], async (g) => { for (const item of (await status()).queues) g.set({ queue: item.name }, item[key]); });
    queue('jobpilot_queue_ready', 'Items waiting to be picked up.', 'ready');
    queue('jobpilot_queue_oldest_ready_seconds', 'Age of the oldest waiting item.', 'oldestReadySeconds');
    queue('jobpilot_queue_running', 'Items being worked on.', 'running');
    queue('jobpilot_queue_stuck', 'Items whose worker lease expired or that never finished.', 'stuck');
    queue('jobpilot_queue_failed_24h', 'Items that failed permanently in the last 24 hours.', 'failed24h');
    gauge('jobpilot_collector_sources', 'Enabled job sources and how many failed on their last attempt.', ['state'], async (g) => {
      const collector = (await status()).components.find((component) => component.name === 'collector');
      g.set({ state: 'enabled' }, Number(collector?.facts.sourcesEnabled ?? 0));
      g.set({ state: 'failing' }, Number(collector?.facts.sourcesFailing ?? 0));
    });
    gauge('jobpilot_ai_calls_today', 'AI calls used and allowed today by this API process.', ['kind'], async (g) => {
      const ai = (await status()).components.find((component) => component.name === 'ai');
      g.set({ kind: 'used' }, Number(ai?.facts.used ?? 0));
      g.set({ kind: 'limit' }, Number(ai?.facts.limit ?? 0));
    });
    gauge('jobpilot_users_active', 'Users active in the last day, week and 30 days (admins excluded).', ['window'], async (g) => {
      const report = await retention();
      g.set({ window: '1d' }, report.active.day); g.set({ window: '7d' }, report.active.week); g.set({ window: '30d' }, report.active.month);
    });
    if (matches) {
      gauge('jobpilot_matches_per_user_7d', 'Jobs queued per searching user in the last 7 days.', ['stat'], async (g) => {
        const report = await matchReport();
        if (report.median !== null) g.set({ stat: 'median' }, report.median);
        if (report.p90 !== null) g.set({ stat: 'p90' }, report.p90);
      });
      gauge('jobpilot_users_zero_matches_7d', 'Users with an active saved search and no matches in the last 7 days.', [], async (g) => { g.set((await matchReport()).zero); });
      gauge('jobpilot_users_not_searching', 'Users with no active saved search (they cannot get matches).', [], async (g) => { g.set((await matchReport()).notSearching); });
    }
    gauge('jobpilot_users_total', 'Accounts (admins excluded).', [], async (g) => { g.set((await retention()).totalUsers); });
    gauge('jobpilot_signups', 'New accounts in the last 7 and 30 days.', ['window'], async (g) => {
      const report = await retention();
      g.set({ window: '7d' }, report.signups.week); g.set({ window: '30d' }, report.signups.month);
    });
    gauge('jobpilot_retention_ratio', 'Share of users active N weeks after signup, averaged over recent cohorts.', ['week'], async (g) => {
      (await retention()).average.forEach((value, index) => { if (value !== null) g.set({ week: String(index + 1) }, value); });
    });
  }

  /** Call when a response finishes. */
  observe(path: string, method: string, statusCode: number, seconds: number): void {
    const module = moduleOf(path);
    this.requests.inc({ module, method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method) ? method : 'OTHER', status: `${Math.floor(statusCode / 100)}xx` });
    this.duration.observe({ module }, seconds);
  }

  error(module: string): void { this.errors.inc({ module }); }

  async render(): Promise<{ contentType: string; body: string }> {
    return { contentType: this.registry.contentType, body: await this.registry.metrics() };
  }
}

/** Constant-time bearer token check. No token configured means /metrics is off. */
export function metricsAuthorized(header: string | undefined, token: string | undefined): boolean {
  if (!token || !header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function readMetricsToken(env: Record<string, string | undefined> = process.env): string | undefined {
  const token = env.JOBPILOT_METRICS_TOKEN?.trim();
  if (!token) return undefined;
  if (token.length < 32) throw new Error('JOBPILOT_METRICS_TOKEN must be at least 32 characters (openssl rand -hex 32).');
  return token;
}
