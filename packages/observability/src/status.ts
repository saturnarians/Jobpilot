/**
 * System status (docs/operations/monitoring.md): one check per module, read from the database the processes
 * already share. Used by GET /api/v1/admin/status, `pnpm admin status` and /metrics.
 *
 * Levels: OK, DEGRADED (working, but needs attention), DOWN (not working), OFF (not configured; not an error).
 * Only counts, ages and codes: never user data, URLs or error messages.
 */
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { Heartbeats, type Heartbeat } from './heartbeats.ts';
import { WORKER_ROLES, rolesOf } from './worker-roles.ts';

export type Level = 'OK' | 'DEGRADED' | 'DOWN' | 'OFF';
export interface Component { name: string; level: Level; detail: string; facts: Record<string, number | string | null> }
export interface QueueStats { name: string; ready: number; oldestReadySeconds: number; running: number; stuck: number; failed24h: number }
export interface StatusReport { level: Level; checkedAt: string; components: Component[]; queues: QueueStats[]; heartbeats: Heartbeat[] }

export interface StatusThresholds {
  /** Worker heartbeat older than this: DOWN. */ workerStaleSeconds: number;
  /** Collector heartbeat older than this: DOWN. */ collectorStaleSeconds: number;
  /** Oldest ready item older than this: DEGRADED. */ queueAgeSeconds: number;
  /** Share of enabled sources whose last run failed: above this is DEGRADED. */ sourceFailureRatio: number;
  /** Backup heartbeat older than this: DEGRADED (only once a backup has ever been recorded). */ backupStaleSeconds: number;
}
export const DEFAULT_THRESHOLDS: StatusThresholds = { workerStaleSeconds: 180, collectorStaleSeconds: 2_700, queueAgeSeconds: 900, sourceFailureRatio: 0.2, backupStaleSeconds: 26 * 3600 };

export function readThresholds(env: Record<string, string | undefined> = process.env): StatusThresholds {
  const minutes = (name: string, fallback: number, max: number) => {
    const raw = env[name];
    // The fallback is in minutes too (it was returned as seconds: an unset worker threshold meant 3 s, not 3 min).
    if (raw === undefined || raw === '') return fallback * 60;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} must be a whole number of minutes from 1 to ${max}.`);
    return value * 60;
  };
  return {
    workerStaleSeconds: minutes('JOBPILOT_ALERT_WORKER_STALE_MINUTES', 3, 1_440),
    collectorStaleSeconds: minutes('JOBPILOT_ALERT_COLLECTOR_STALE_MINUTES', 45, 2_880),
    queueAgeSeconds: minutes('JOBPILOT_ALERT_QUEUE_AGE_MINUTES', 15, 1_440),
    sourceFailureRatio: DEFAULT_THRESHOLDS.sourceFailureRatio,
    backupStaleSeconds: minutes('JOBPILOT_ALERT_BACKUP_STALE_MINUTES', 26 * 60, 10_080),
  };
}

export interface ModuleConfig {
  /** `used` is null where this process does not make AI calls (the CLI). */
  /** used is null when the count is not shared (the admin CLI's in-memory budget). */
  ai: { configured: boolean; used: number | null; limit: number; perUserLimit?: number | null; usersAtLimit?: number; byPurpose?: Record<string, number> } | null;
  email: boolean;
  search: boolean;
  /** CV virus scanner; null = none (development only: production refuses uploads without one). */
  scanner?: { kind: string; ping: () => Promise<boolean> } | null;
  /** Word → PDF converter for CV uploads; null = none (production then refuses Word uploads; PDFs still work). */
  converter?: { kind: string; ping: () => Promise<boolean> } | null;
}

const RANK: Record<Level, number> = { OK: 0, OFF: 0, DEGRADED: 1, DOWN: 2 };
const worst = (levels: Level[]): Level => levels.reduce<Level>((a, b) => (RANK[b] > RANK[a] ? b : a), 'OK');
const seconds = (from: string | null | undefined, now: Date) => (from ? Math.max(0, Math.round((now.getTime() - Date.parse(from)) / 1000)) : null);

export class SystemStatus {
  private readonly database: DatabasePort;
  private readonly config: () => ModuleConfig | Promise<ModuleConfig>;
  private readonly thresholds: StatusThresholds;
  private readonly now: () => Date;

  constructor(database: DatabasePort, config: () => ModuleConfig | Promise<ModuleConfig>, thresholds: StatusThresholds = DEFAULT_THRESHOLDS, now: () => Date = () => new Date()) {
    this.database = database; this.config = config; this.thresholds = thresholds; this.now = now;
  }

  async report(): Promise<StatusReport> {
    const now = this.now();
    const components: Component[] = [];
    // Database first: if it fails, nothing else can be read.
    const started = performance.now();
    try {
      await this.database.queryOne('SELECT 1 AS ok');
    } catch {
      return { level: 'DOWN', checkedAt: now.toISOString(), components: [{ name: 'database', level: 'DOWN', detail: 'The database cannot be read.', facts: {} }], queues: [], heartbeats: [] };
    }
    const latencyMs = Math.round(performance.now() - started);
    components.push({ name: 'database', level: latencyMs > 500 ? 'DEGRADED' : 'OK', detail: `Answered in ${latencyMs} ms.`, facts: { latencyMs } });

    const heartbeats = await new Heartbeats(this.database, this.now).list();
    const beat = (service: string) => heartbeats.find((item) => item.service === service);

    // Workers may be split by role (worker-roles.ts): each role must be run by a live process. The worker's age is
    // that of its least recently covered role, so one number (and one alert) still says "background work stopped",
    // and a leftover heartbeat from before a split does not count once other processes cover its roles.
    const workerBeats = heartbeats.filter((item) => rolesOf(item.service));
    const coverage = WORKER_ROLES.map((role) => {
      const ages = workerBeats.filter((item) => rolesOf(item.service)!.includes(role)).map((item) => seconds(item.lastSeenAt, now)!);
      return { role, age: ages.length ? Math.min(...ages) : null };
    });
    const uncovered = coverage.filter((item) => item.age === null || item.age > this.thresholds.workerStaleSeconds).map((item) => item.role);
    const workerAge = coverage.some((item) => item.age === null) ? null : Math.max(...coverage.map((item) => item.age!));
    const live = workerBeats.filter((item) => seconds(item.lastSeenAt, now)! <= this.thresholds.workerStaleSeconds);
    const stale = live.flatMap((item) => Array.isArray(item.details.stale) ? (item.details.stale as unknown[]).filter((loop): loop is string => typeof loop === 'string') : []);
    const split = live.length > 1 || live.some((item) => item.service !== 'worker');
    components.push(!workerBeats.length
      ? { name: 'worker', level: 'DOWN', detail: 'The worker has never reported. Is it running?', facts: { ageSeconds: null } }
      : uncovered.length
        ? { name: 'worker', level: 'DOWN', detail: live.length ? `No live worker runs: ${uncovered.join(', ')}.` : `No heartbeat for ${workerAge ?? '?'} s.`, facts: { ageSeconds: workerAge, uncoveredRoles: uncovered.length } }
        : stale.length
          ? { name: 'worker', level: 'DEGRADED', detail: `Running, but stuck: ${stale.join(', ')}.`, facts: { ageSeconds: workerAge, staleLoops: stale.length } }
          : { name: 'worker', level: 'OK', detail: split ? `${live.length} processes (${live.map((item) => item.service).join(', ')}); every role reported within ${workerAge} s.` : `Heartbeat ${workerAge} s ago.`, facts: { ageSeconds: workerAge, staleLoops: 0 } });

    const collector = beat('collector');
    const collectorAge = seconds(collector?.lastSeenAt, now);
    const sources = await this.sourceHealth();
    let collectorLevel: Level = 'OK';
    let collectorDetail = `Last pass ${collectorAge} s ago; ${sources.failing} of ${sources.enabled} sources failing.`;
    if (collectorAge === null) { collectorLevel = 'DOWN'; collectorDetail = 'The collector has never reported. Is it running?'; }
    else if (collectorAge > this.thresholds.collectorStaleSeconds) { collectorLevel = 'DOWN'; collectorDetail = `No collection pass for ${collectorAge} s.`; }
    else if (sources.enabled && sources.failing / sources.enabled > this.thresholds.sourceFailureRatio) collectorLevel = 'DEGRADED';
    components.push({ name: 'collector', level: collectorLevel, detail: collectorDetail, facts: { ageSeconds: collectorAge, sourcesEnabled: sources.enabled, sourcesFailing: sources.failing, newestJobSeconds: seconds(sources.newestJob, now) } });

    const queues = await this.queues(now);
    for (const queue of queues) {
      const level: Level = queue.stuck > 0 ? 'DEGRADED' : queue.oldestReadySeconds > this.thresholds.queueAgeSeconds ? 'DEGRADED' : queue.failed24h > 0 ? 'DEGRADED' : 'OK';
      const detail = level === 'OK' ? `${queue.ready} waiting, ${queue.running} running.`
        : [queue.stuck ? `${queue.stuck} stuck` : '', queue.oldestReadySeconds > this.thresholds.queueAgeSeconds ? `oldest waiting ${Math.round(queue.oldestReadySeconds / 60)} min` : '',
          queue.failed24h ? `${queue.failed24h} failed in 24 h` : ''].filter(Boolean).join(', ') + '.';
      components.push({ name: `queue:${queue.name}`, level, detail, facts: { ...queue } as unknown as Record<string, number> });
    }

    const backup = beat('backup');
    const backupAge = seconds(backup?.lastSeenAt, now);
    components.push(backupAge === null
      ? { name: 'backup', level: 'DEGRADED', detail: 'No backup has been recorded. Turn on the backup container (docs/operations/backups.md).', facts: { ageSeconds: null } }
      : { name: 'backup', level: backupAge > this.thresholds.backupStaleSeconds ? 'DEGRADED' : 'OK', detail: `Last backup ${Math.round(backupAge / 3600)} h ago.`, facts: { ageSeconds: backupAge } });

    const config = await this.config();
    if (!config.ai) components.push({ name: 'ai', level: 'OFF', detail: 'No AI model configured; word-matching fallbacks are used.', facts: {} });
    else {
      const { used, limit, perUserLimit = null, usersAtLimit = 0, byPurpose = {} } = config.ai;
      const purposes = Object.entries(byPurpose).sort((a, b) => b[1] - a[1]).map(([purpose, calls]) => `${purpose.toLowerCase().replace('_', ' ')} ${calls}`).join(', ');
      components.push(used === null
        ? { name: 'ai', level: 'OK', detail: `Configured; up to ${limit} calls a day.`, facts: { used: null, limit } }
        // DEGRADED once everyone's limit is reached: from then on every user gets the non-AI fallback until midnight UTC.
        : { name: 'ai', level: limit && used >= limit ? 'DEGRADED' : 'OK',
          detail: `${used} of ${limit} calls used today, all processes (resets at midnight UTC)${purposes ? `: ${purposes}` : ''}.`
            + (perUserLimit ? ` ${usersAtLimit} user(s) used their full ${perUserLimit}.` : ''),
          facts: { used, limit, perUserLimit, usersAtLimit } });
    }
    if (config.scanner === null || config.scanner === undefined) {
      components.push({ name: 'scanner', level: 'OFF', detail: 'No virus scanner; CVs are stored unscanned (development only).', facts: {} });
    } else {
      const ready = await config.scanner.ping();
      components.push({ name: 'scanner', level: ready ? 'OK' : 'DOWN',
        detail: ready ? `${config.scanner.kind} is answering.` : `${config.scanner.kind} is not answering: CV uploads are refused until it is back (it can take a few minutes to load after a restart).`,
        facts: { ready: ready ? 1 : 0 } });
    }
    if (config.converter) {
      const ready = await config.converter.ping();
      components.push({ name: 'converter', level: ready ? 'OK' : 'DEGRADED',
        detail: ready ? `${config.converter.kind} is answering; Word CVs are turned into PDFs.` : `${config.converter.kind} is not answering: Word CV uploads are refused until it is back; PDF uploads still work.`,
        facts: { ready: ready ? 1 : 0 } });
    } else if (config.converter === null) {
      components.push({ name: 'converter', level: 'OFF', detail: 'No Word → PDF converter; only PDF CVs can be uploaded in production.', facts: {} });
    }
    components.push({ name: 'email', level: config.email ? 'OK' : 'OFF', detail: config.email ? 'Configured.' : 'Not configured; emails are skipped (development only).', facts: {} });
    components.push({ name: 'search', level: config.search ? 'OK' : 'OFF', detail: config.search ? 'Configured.' : 'No web search provider; warm intro uses the posting and your pages.', facts: {} });

    return { level: worst(components.map((component) => component.level)), checkedAt: now.toISOString(), components, queues, heartbeats };
  }

  private async sourceHealth(): Promise<{ enabled: number; failing: number; newestJob: string | null }> {
    // The latest real attempt of each enabled source (cooldown skips and disabled runs are not attempts).
    const row = await this.database.queryOne<{ enabled: number; failing: number }>(`SELECT COUNT(*) AS enabled,
      SUM(CASE WHEN (SELECT r.status FROM job_source_runs r WHERE r.source_id = s.id AND r.status NOT IN ('QUOTA_EXCEEDED', 'DISABLED')
        ORDER BY r.started_at DESC LIMIT 1) IN ('FAILED', 'BLOCKED', 'RATE_LIMITED') THEN 1 ELSE 0 END) AS failing
      FROM job_sources s WHERE s.enabled = 1`);
    const newest = await this.database.queryOne<{ at: string | null }>('SELECT MAX(last_seen_at) AS at FROM jobs');
    return { enabled: Number(row?.enabled ?? 0), failing: Number(row?.failing ?? 0), newestJob: newest?.at ?? null };
  }

  /** The three work queues: job-page reading (intake), form filling (prefill), and the hands-off pipeline. */
  private async queues(now: Date): Promise<QueueStats[]> {
    const iso = now.toISOString();
    const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
    const halfHourAgo = new Date(now.getTime() - 30 * 60_000).toISOString();
    const intake = await this.database.queryOne<{ ready: number; oldest: string | null; running: number; stuck: number; failed: number }>(`SELECT
      SUM(CASE WHEN status = 'PENDING' AND available_at <= $1 THEN 1 ELSE 0 END) AS ready,
      MIN(CASE WHEN status = 'PENDING' AND available_at <= $1 THEN available_at END) AS oldest,
      SUM(CASE WHEN status = 'PROCESSING' AND lease_until > $1 THEN 1 ELSE 0 END) AS running,
      SUM(CASE WHEN status = 'PROCESSING' AND lease_until <= $1 THEN 1 ELSE 0 END) AS stuck,
      SUM(CASE WHEN status = 'FAILED' AND dead_lettered_at >= $2 THEN 1 ELSE 0 END) AS failed
      FROM instant_apply_outbox`, [iso, dayAgo]);
    const prefill = await this.database.queryOne<{ ready: number; oldest: string | null; running: number; stuck: number; failed: number }>(`SELECT
      SUM(CASE WHEN status = 'QUEUED' THEN 1 ELSE 0 END) AS ready,
      MIN(CASE WHEN status = 'QUEUED' THEN created_at END) AS oldest,
      SUM(CASE WHEN status = 'RUNNING' AND lease_until > $1 THEN 1 ELSE 0 END) AS running,
      SUM(CASE WHEN status = 'RUNNING' AND (lease_until IS NULL OR lease_until <= $1) THEN 1 ELSE 0 END) AS stuck,
      SUM(CASE WHEN status = 'FAILED' AND updated_at >= $2 THEN 1 ELSE 0 END) AS failed
      FROM prefill_rehearsals`, [iso, dayAgo]);
    // Pipeline: QUEUED items wait for the user or automation by design, so only PREPARING that never finishes counts.
    const pipeline = await this.database.queryOne<{ ready: number; running: number; stuck: number; failed: number }>(`SELECT
      SUM(CASE WHEN status = 'QUEUED' THEN 1 ELSE 0 END) AS ready,
      SUM(CASE WHEN status = 'PREPARING' AND updated_at > $1 THEN 1 ELSE 0 END) AS running,
      SUM(CASE WHEN status = 'PREPARING' AND updated_at <= $1 THEN 1 ELSE 0 END) AS stuck,
      SUM(CASE WHEN status = 'FAILED' AND updated_at >= $2 THEN 1 ELSE 0 END) AS failed
      FROM application_queue`, [halfHourAgo, dayAgo]);
    const n = (value: unknown) => Number(value ?? 0);
    return [
      { name: 'intake', ready: n(intake?.ready), oldestReadySeconds: seconds(intake?.oldest, now) ?? 0, running: n(intake?.running), stuck: n(intake?.stuck), failed24h: n(intake?.failed) },
      { name: 'prefill', ready: n(prefill?.ready), oldestReadySeconds: seconds(prefill?.oldest, now) ?? 0, running: n(prefill?.running), stuck: n(prefill?.stuck), failed24h: n(prefill?.failed) },
      { name: 'pipeline', ready: n(pipeline?.ready), oldestReadySeconds: 0, running: n(pipeline?.running), stuck: n(pipeline?.stuck), failed24h: n(pipeline?.failed) },
    ];
  }
}
