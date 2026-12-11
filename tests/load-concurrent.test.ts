import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSimulatorDatabase, percentile, pickRequest, summarize, toTable, TRAFFIC_MIX, type Sample } from '../scripts/load/concurrent-lib.ts';

test('the traffic mix adds up to 100% and matches k6-browse.js shares', () => {
  assert.equal(Math.round(TRAFFIC_MIX.reduce((sum, entry) => sum + entry.share, 0) * 100), 100);
  const counts: Record<string, number> = {};
  for (let i = 0; i < 10_000; i++) { const { kind } = pickRequest(i / 10_000); counts[kind] = (counts[kind] ?? 0) + 1; }
  assert.equal(counts['jobs.search'], 4000);
  assert.equal(counts.health, 1000);
  assert.match(pickRequest(0).path, /^\/api\/v1\/jobs\?query=/);
  assert.equal(pickRequest(0.999).path, '/health');
});

test('refuses any database that is not entirely simulator users', () => {
  assert.doesNotThrow(() => assertSimulatorDatabase(['sim-0@sim.example', 'sim-1@sim.example'], 2));
  assert.throws(() => assertSimulatorDatabase(['sim-0@sim.example', 'ada@company.com'], 1), /not simulator users/);
  assert.throws(() => assertSimulatorDatabase(['sim-0@sim.example.com'], 1), /not simulator users/, 'look-alike domains are real');
  assert.throws(() => assertSimulatorDatabase([], 1), /no users/);
  assert.throws(() => assertSimulatorDatabase(['sim-0@sim.example'], 5), /more than the 1 simulated users/);
});

test('summary leaves out the ramp-up, counts no-answer as failed and gives a verdict', () => {
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95), 10);
  assert.equal(percentile([], 0.5), 0);
  const samples: Sample[] = [
    [500, 'health', 9999, 0], // during ramp-up: ignored
    ...Array.from({ length: 98 }, (_, i): Sample => [2000 + i, 'jobs.search', 20, 200]),
    [3000, 'jobs.search', 30_000, 0], [3001, 'health', 5, 503],
  ];
  const summary = summarize(samples, 100, 11, 1);
  assert.equal(summary.overall.requests, 100);
  assert.equal(summary.overall.errors, 2);
  assert.equal(summary.overall.perSecond, 10);
  assert.deepEqual(summary.statuses, { 0: 1, 200: 98, 503: 1 });
  assert.match(summary.verdict, /^Overloaded: 2\.0% failed/);
  assert.match(toTable(summary), /no answer=1/);
  const healthy = summarize(Array.from({ length: 50 }, (_, i): Sample => [2000 + i, 'health', 3, 200]), 10, 11, 1);
  assert.match(healthy.verdict, /^Healthy/);
});
