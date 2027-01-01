/**
 * Heartbeats (docs/operations/monitoring.md): background processes record that they are alive, in the database
 * (read by the status report and /metrics) and optionally by pinging an outside "dead-man's switch" URL
 * (healthchecks.io, an Uptime Kuma push monitor, or any URL that alerts when pings stop).
 *
 * The worker reports each loop separately: the process can be running while one loop is stuck.
 */
import type { DatabasePort } from '../../persistence/src/database-port.ts';

/** "worker", or "worker:<roles>" for a worker that runs only some roles (worker-roles.ts). */
export type HeartbeatService = 'worker' | `worker:${string}` | 'collector' | 'backup';
export interface Heartbeat { service: HeartbeatService; instance: string; startedAt: string; lastSeenAt: string; details: Record<string, unknown> }

export class Heartbeats {
  private readonly database: DatabasePort;
  private readonly now: () => Date;
  constructor(database: DatabasePort, now: () => Date = () => new Date()) { this.database = database; this.now = now; }

  async beat(service: HeartbeatService, instance: string, startedAt: string, details: Record<string, unknown> = {}): Promise<void> {
    const json = JSON.stringify(details).slice(0, 4000);
    await this.database.execute(`INSERT INTO service_heartbeats (service, instance, started_at, last_seen_at, details_json) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (service) DO UPDATE SET instance = excluded.instance, started_at = excluded.started_at, last_seen_at = excluded.last_seen_at,
      details_json = excluded.details_json`, [service, instance, startedAt, this.now().toISOString(), json]);
  }

  async list(): Promise<Heartbeat[]> {
    const rows = await this.database.query<{ service: HeartbeatService; instance: string; startedAt: string; lastSeenAt: string; detailsJson: string }>(
      'SELECT service, instance, started_at AS "startedAt", last_seen_at AS "lastSeenAt", details_json AS "detailsJson" FROM service_heartbeats ORDER BY service');
    return rows.map(({ detailsJson, ...row }) => ({ ...row, details: safeJson(detailsJson) }));
  }
}

function safeJson(value: string): Record<string, unknown> {
  try { const parsed = JSON.parse(value) as unknown; return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}; } catch { return {}; }
}

/**
 * Pings a dead-man's-switch URL. Only https (or http to localhost/private hosts for a self-hosted Uptime Kuma).
 * Never throws: monitoring must not break the work it watches. Returns whether the ping was accepted.
 */
export async function pingHeartbeatUrl(url: string | undefined, fetcher: typeof fetch = fetch): Promise<boolean> {
  if (!url) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetcher(url, { method: 'GET', signal: controller.signal, redirect: 'error' });
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch { return false; } finally { clearTimeout(timer); }
}

/** Validates a heartbeat URL from configuration; a bad value fails startup instead of silently never alerting. */
export function readHeartbeatUrl(name: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`${name} must be a URL.`); }
  const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|uptime-kuma$)/.test(url.hostname) || !url.hostname.includes('.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error(`${name} must use https (http only for a self-hosted monitor on this network).`);
  return url.href;
}

/**
 * Tracks when each loop last made progress, beats every `intervalMs`, and pings the outside URL only while every
 * loop is fresh, so a stuck loop stops the pings and the outside monitor alerts.
 */
export class LoopTracker {
  private readonly ticks = new Map<string, number>();
  private readonly staleMs: number;
  constructor(staleMs: number) { this.staleMs = staleMs; }
  tick(loop: string, at = Date.now()): void { this.ticks.set(loop, at); }
  snapshot(at = Date.now()): { loops: Record<string, string>; stale: string[] } {
    const loops: Record<string, string> = {};
    const stale: string[] = [];
    for (const [loop, tick] of this.ticks) {
      loops[loop] = new Date(tick).toISOString();
      if (at - tick > this.staleMs) stale.push(loop);
    }
    return { loops, stale };
  }
}
