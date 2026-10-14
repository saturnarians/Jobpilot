const baseUrl = (process.env.JOBPILOT_LOAD_BASE_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const path = process.env.JOBPILOT_LOAD_PATH ?? '/health';
const concurrency = boundedInt(process.env.JOBPILOT_LOAD_CONCURRENCY, 5, 1, 50);
const requests = boundedInt(process.env.JOBPILOT_LOAD_REQUESTS, 50, 1, 5000);
const samples = [];
let next = 0;
let failures = 0;
const started = performance.now();
async function worker() {
  while (true) {
    const index = next++;
    if (index >= requests) return;
    const before = performance.now();
    try {
      const response = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(5000) });
      await response.arrayBuffer();
      samples.push({ ms: performance.now() - before, status: response.status });
      if (!response.ok) failures++;
    } catch {
      samples.push({ ms: performance.now() - before, status: 0 });
      failures++;
    }
  }
}
await Promise.all(Array.from({ length: concurrency }, () => worker()));
samples.sort((a, b) => a.ms - b.ms);
const elapsedMs = performance.now() - started;
const report = {
  target: `${baseUrl}${path}`, requests, concurrency, failures,
  elapsedMs: Math.round(elapsedMs), requestsPerSecond: Number((requests / (elapsedMs / 1000)).toFixed(2)),
  latencyMs: { p50: percentile(samples, 0.50), p95: percentile(samples, 0.95), p99: percentile(samples, 0.99), max: Math.round(samples.at(-1)?.ms ?? 0) },
  statusCounts: Object.fromEntries([...new Set(samples.map((sample) => sample.status))].map((status) => [status, samples.filter((sample) => sample.status === status).length])),
  note: 'Smoke measurement only; not a load-test certification or an SLO claim. Run only against systems you own or are authorized to test.',
};
console.log(JSON.stringify(report, null, 2));
if (failures > 0) process.exitCode = 1;
function percentile(values, p) { return Math.round((values[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)]?.ms ?? 0) * 100) / 100; }
function boundedInt(value, fallback, min, max) { const parsed = Number(value ?? fallback); return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback; }
