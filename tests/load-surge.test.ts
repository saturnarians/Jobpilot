import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeAddress, summarizeSurge, surgeTable, type SurgeSample } from '../scripts/load/surge-lib.ts';
import { startStandInModel } from '../scripts/load/stand-in-model.ts';

test('fake addresses are distinct, valid and in the shared (CGNAT) range', () => {
  const seen = new Set(Array.from({ length: 70_000 }, (_, index) => fakeAddress(index)));
  assert.equal(seen.size, 70_000);
  for (const address of [fakeAddress(0), fakeAddress(69_999)]) assert.match(address, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/);
});

test('the surge verdict names the first problem: a blocked site, then refusals, then failures', () => {
  const quick = { p50: 2, p95: 5, max: 40, samples: 10 }, lag = { p99Ms: 5, maxMs: 9 };
  const run = { users: 4, ramp: 1, sameIp: false };
  const ok: SurgeSample[] = [[0, 50, 200], [1, 60, 200], [2, 70, 200], [3, 80, 200]];
  assert.match(summarizeSurge(ok, 1, quick, lag, run).verdict, /^Healthy: 4 signed in/);
  assert.match(summarizeSurge(ok, 1, { ...quick, max: 17_000 }, lag, run).verdict, /^Blocked: .* 17\.0 s/);
  const refused: SurgeSample[] = [[0, 1, 200], [1, 1, 429], [2, 1, 429], [3, 1, 429]];
  assert.match(summarizeSurge(refused, 1, quick, lag, run).verdict, /^Rate-limited: 3 of 4/);
  const dropped: SurgeSample[] = [[0, 1, 200], [1, 1, 0], [2, 1, 200], [3, 1, 200]];
  const summary = summarizeSurge(dropped, 2, quick, lag, run);
  assert.match(summary.verdict, /^Failing: only 3 of 4/);
  assert.equal(summary.perSecond, 2);
  assert.match(surgeTable(summary), /no answer=1/);
});

test('the stand-in model answers each purpose, counts repeats and peak parallel calls, and refuses beyond its limit', async (t) => {
  const model = await startStandInModel({ latencyMs: 50, maxParallel: 2 });
  t.after(() => model.close());
  const call = (purpose: string, text: string) => fetch(`${model.url}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: text }], response_format: { json_schema: { name: purpose } } }) });
  const [a, b, c] = await Promise.all([call('job_fit', 'x'), call('job_fit', 'x'), call('page_kind', 'y')]);
  const statuses = [a.status, b.status, c.status].sort();
  assert.deepEqual(statuses, [200, 200, 429], 'the third parallel call is refused');
  const answered = await (await call('job_fit', 'x')).json() as { choices: Array<{ message: { content: string } }> };
  assert.deepEqual(JSON.parse(answered.choices[0]!.message.content), { score: 7, reasons: ['Stand-in reason'], missing: [] });
  assert.equal(model.stats.peakParallel, 2);
  assert.ok(model.stats.repeats >= 1, 'the same job_fit request again is a repeat');
});

test('a load test takes exactly one database: a SQLite file or a postgres:// URL', async () => {
  const { chooseSource } = await import('../scripts/load/load-database.ts');
  assert.match(String(chooseSource('a.sqlite', 'postgres://x/y')), /not both/);
  assert.match(String(chooseSource(undefined, 'mysql://x/y')), /postgres:\/\//);
  assert.deepEqual(chooseSource(undefined, 'postgres://u@h:5432/jobpilot_sim'), { url: 'postgres://u@h:5432/jobpilot_sim' });
  assert.match(String(chooseSource('/no/such/file.sqlite', undefined)), /pnpm sim:users/);
});
