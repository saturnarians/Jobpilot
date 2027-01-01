/** Pure parts of the sign-in surge test (scripts/load/signin-surge.ts), so tests can cover them. */
import { percentile } from './concurrent-lib.ts';

/** One login: start offset (ms), duration (ms), HTTP status (0 = no answer). */
export type SurgeSample = [startMs: number, durationMs: number, status: number];

export interface SurgeSummary {
  users: number; rampSeconds: number; sameIp: boolean; database?: 'sqlite' | 'postgres'; seconds: number;
  signedIn: number; perSecond: number; statuses: Record<string, number>;
  login: { p50: number; p95: number; max: number };
  health: { p50: number; p95: number; max: number; samples: number };
  eventLoop: { p99Ms: number; maxMs: number };
  verdict: string;
}

/** A distinct address per simulated user, from 100.64.0.0/10: the shared range mobile networks use for CGNAT. */
export function fakeAddress(index: number): string {
  return `100.${64 + ((index >> 16) & 63)}.${(index >> 8) & 255}.${index & 255}`;
}

export function summarizeSurge(samples: SurgeSample[], seconds: number, health: SurgeSummary['health'], eventLoop: SurgeSummary['eventLoop'],
  run: { users: number; ramp: number; sameIp: boolean; database?: 'sqlite' | 'postgres' }): SurgeSummary {
  const durations = samples.map((sample) => sample[1]).sort((a, b) => a - b);
  const statuses: Record<string, number> = {};
  for (const sample of samples) statuses[sample[2]] = (statuses[sample[2]] ?? 0) + 1;
  const signedIn = statuses['200'] ?? 0;
  const limited = statuses['429'] ?? 0;
  const verdict = health.max > 2000
    ? `Blocked: the rest of the site waited up to ${(health.max / 1000).toFixed(1)} s while passwords were checked.`
    : limited > samples.length * 0.01
      ? `Rate-limited: ${limited} of ${samples.length} real users were refused ("too many attempts").`
      : signedIn < samples.length * 0.99
        ? `Failing: only ${signedIn} of ${samples.length} signed in.`
        : `Healthy: ${signedIn} signed in; the rest of the site stayed under ${health.max} ms.`;
  return {
    users: run.users, rampSeconds: run.ramp, sameIp: run.sameIp, ...(run.database ? { database: run.database } : {}), seconds: Number(seconds.toFixed(1)),
    signedIn, perSecond: Math.round(signedIn / Math.max(0.001, seconds)), statuses,
    login: { p50: percentile(durations, 0.5), p95: percentile(durations, 0.95), max: Math.round(durations.at(-1) ?? 0) },
    health, eventLoop, verdict,
  };
}

export function surgeTable(summary: SurgeSummary): string {
  return [
    `${summary.database ? `[${summary.database}] ` : ''}${summary.users} logins over ${summary.rampSeconds} s${summary.sameIp ? ' from one address' : ''}, done in ${summary.seconds} s`,
    `Signed in: ${summary.signedIn} (${summary.perSecond}/s). HTTP status counts: ${Object.entries(summary.statuses).map(([status, count]) => `${status === '0' ? 'no answer' : status}=${count}`).join(', ')}`,
    `Login time:     p50 ${summary.login.p50} ms, p95 ${summary.login.p95} ms, slowest ${summary.login.max} ms`,
    `/health meanwhile: p50 ${summary.health.p50} ms, p95 ${summary.health.p95} ms, slowest ${summary.health.max} ms (${summary.health.samples} checks)`,
    `Event loop lag:  p99 ${summary.eventLoop.p99Ms} ms, max ${summary.eventLoop.maxMs} ms`,
    summary.verdict,
  ].join('\n');
}
