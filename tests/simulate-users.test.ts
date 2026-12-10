import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const simulate = (seed: string) => JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/sim/simulate-users.ts',
  '--users', '25', '--jobs', '300', '--seed', seed, '--json'], { encoding: 'utf8', env: { ...process.env, JOBPILOT_DB_PATH: '/nonexistent/never-used.sqlite' } }));

test('the user simulation is repeatable for a seed and reports matches per user', () => {
  const first = simulate('7');
  const again = simulate('7');
  assert.deepEqual({ ...first.report, generatedAt: '' }, { ...again.report, generatedAt: '' }, 'same seed, same result');
  assert.equal(first.report.users, 25);
  assert.equal(first.report.searching + first.report.notSearching, 25);
  assert.equal(first.report.distribution.reduce((sum: number, bucket: { users: number }) => sum + bucket.users, 0), first.report.searching);
  assert.ok(first.byProfile.length > 0 && first.byRole.length > 0);
});
