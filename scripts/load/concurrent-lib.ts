/**
 * Pure parts of the concurrent-users load test (scripts/load/concurrent-users.ts): the traffic mix, the safety check
 * on the database, and the summary. No network or database here, so tests can cover them.
 */

/** Same mix as scripts/load/k6-browse.js, so results compare with the k6 run. */
export const TRAFFIC_MIX: Array<{ kind: string; share: number; path: (pick: <T>(list: T[]) => T) => string }> = [
  { kind: 'jobs.search', share: 0.40, path: (pick) => `/api/v1/jobs?query=${pick(TERMS)}&location=${pick(PLACES)}&limit=20&offset=${pick([0, 20, 40, 60, 80])}` },
  { kind: 'jobs.filtered', share: 0.10, path: (pick) => `/api/v1/jobs?query=${pick(TERMS)}&minPay=80000&payCurrency=USD&exclude=crypto&limit=20` },
  { kind: 'recommendations', share: 0.10, path: () => '/api/v1/recommendations' },
  { kind: 'queue', share: 0.08, path: () => '/api/v1/queue' },
  { kind: 'saved', share: 0.07, path: () => '/api/v1/jobs/saved' },
  { kind: 'page', share: 0.15, path: (pick) => pick(['/jobs', '/dashboard', '/jobs/chat', '/resume']) },
  { kind: 'health', share: 0.10, path: () => '/health' },
];
const TERMS = ['engineer', 'backend', 'designer', 'data', 'devops', 'product', 'mobile', 'senior', 'remote', ''];
const PLACES = ['', 'Lagos', 'London', 'Remote', 'Berlin'];

/** One request: which kind and which path, from a random number in [0, 1). */
export function pickRequest(roll: number, random: () => number = Math.random): { kind: string; path: string } {
  const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
  let total = 0;
  for (const entry of TRAFFIC_MIX) {
    total += entry.share;
    if (roll < total) return { kind: entry.kind, path: entry.path(pick) };
  }
  const last = TRAFFIC_MIX[TRAFFIC_MIX.length - 1];
  return { kind: last.kind, path: last.path(pick) };
}

/**
 * The test writes sessions into the database, so it only runs on a simulator database: every user must have a
 * simulator address (sim-N@sim.example, scripts/sim/simulate-users.ts). A real database always has real addresses.
 */
export function assertSimulatorDatabase(emails: string[], requestedUsers: number): void {
  if (!emails.length) throw new Error('This database has no users. Make one with: pnpm sim:users --users 5000 --jobs 10000 --keep');
  const real = emails.filter((email) => !/^sim-\d+@sim\.example$/.test(email));
  if (real.length) throw new Error(`Refusing to run: ${real.length} user(s) are not simulator users. Point --db at a database made by pnpm sim:users --keep, never a real one.`);
  if (requestedUsers > emails.length) throw new Error(`--users ${requestedUsers} is more than the ${emails.length} simulated users in this database.`);
}

/** One finished request: start offset (ms from test start), kind, duration (ms), HTTP status (0 = no answer). */
export type Sample = [startMs: number, kind: string, durationMs: number, status: number];

export interface Stats { requests: number; perSecond: number; errorRate: number; p50: number; p95: number; p99: number; errors: number }
export interface Summary {
  users: number; seconds: number; rampSeconds: number; overall: Stats; byKind: Record<string, Stats>;
  statuses: Record<string, number>; verdict: string;
}

export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return Math.round(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))]);
}

function stats(samples: Sample[], seconds: number): Stats {
  const durations = samples.map((sample) => sample[2]).sort((a, b) => a - b);
  const errors = samples.filter((sample) => sample[3] !== 200).length;
  return { requests: samples.length, perSecond: Math.round(samples.length / Math.max(1, seconds)), errors,
    errorRate: Number((errors / Math.max(1, samples.length)).toFixed(4)),
    p50: percentile(durations, 0.5), p95: percentile(durations, 0.95), p99: percentile(durations, 0.99) };
}

/** Steady state only: requests that started after every user had joined. */
export function summarize(samples: Sample[], users: number, seconds: number, rampSeconds: number): Summary {
  const steady = samples.filter((sample) => sample[0] >= rampSeconds * 1000);
  const steadySeconds = seconds - rampSeconds;
  const byKind: Record<string, Stats> = {};
  for (const kind of [...new Set(steady.map((sample) => sample[1]))].sort()) byKind[kind] = stats(steady.filter((sample) => sample[1] === kind), steadySeconds);
  const statuses: Record<string, number> = {};
  for (const sample of steady) statuses[sample[3]] = (statuses[sample[3]] ?? 0) + 1;
  const overall = stats(steady, steadySeconds);
  const verdict = overall.errorRate > 0.01 || overall.p95 > 2000
    ? `Overloaded: ${(overall.errorRate * 100).toFixed(1)}% failed, slowest 5% took over ${(overall.p95 / 1000).toFixed(1)} s.`
    : overall.p95 > 500 ? `Holding, but slow: slowest 5% took ${overall.p95} ms.` : `Healthy: slowest 5% under ${overall.p95} ms, ${(overall.errorRate * 100).toFixed(2)}% failed.`;
  return { users, seconds, rampSeconds, overall, byKind, statuses, verdict };
}

export function toTable(summary: Summary): string {
  const row = (name: string, item: Stats) => `${name.padEnd(17)}${String(item.requests).padStart(8)}${String(item.perSecond).padStart(7)}/s`
    + `${String(item.p50).padStart(8)}${String(item.p95).padStart(8)}${String(item.p99).padStart(8)} ms${(item.errorRate * 100).toFixed(1).padStart(8)}%`;
  return [
    `${summary.users} simulated users, ${summary.seconds} s (first ${summary.rampSeconds} s ramp-up left out)`,
    `${'endpoint'.padEnd(17)}${'requests'.padStart(8)}${'rate'.padStart(9)}${'p50'.padStart(8)}${'p95'.padStart(8)}${'p99'.padStart(8)}${'failed'.padStart(12)}`,
    ...Object.entries(summary.byKind).map(([kind, item]) => row(kind, item)),
    row('ALL', summary.overall),
    `HTTP status counts: ${Object.entries(summary.statuses).map(([status, count]) => `${status === '0' ? 'no answer' : status}=${count}`).join(', ')}`,
    summary.verdict,
  ].join('\n');
}
