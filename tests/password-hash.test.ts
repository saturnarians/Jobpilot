import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PasswordBusyError, PasswordHasher, passwordHasherFromEnv } from '../packages/identity/src/password-hash.ts';
import { SIGN_IN_LIMITS, emailLimitKey, networkOf } from '../apps/api/src/http/sign-in-limits.ts';

test('hashes in the same format as before, so passwords saved with scryptSync still work', async () => {
  const hasher = new PasswordHasher();
  const salt = randomBytes(16).toString('hex');
  const old = `${salt}:${scryptSync('correct horse battery staple', salt, 64).toString('hex')}`;
  assert.equal(await hasher.verify('correct horse battery staple', old), true);
  assert.equal(await hasher.verify('wrong horse battery staple', old), false);
  const fresh = await hasher.hash('another long password');
  assert.match(fresh, /^[0-9a-f]{32}:[0-9a-f]{128}$/);
  assert.equal(await hasher.verify('another long password', fresh), true);
  assert.equal(await hasher.verify('anything', 'not-a-hash'), false);
});

test('the event loop keeps running while passwords are checked', async () => {
  const hasher = new PasswordHasher({ concurrency: 2 });
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  const started = performance.now();
  await Promise.all(Array.from({ length: 20 }, (_, n) => hasher.hash(`password number ${n} long`)));
  const elapsed = performance.now() - started;
  clearInterval(timer);
  // A blocked loop would tick only between hashes; a free one ticks about every 5 ms throughout.
  assert.ok(ticks >= (elapsed / 5) * 0.5, `the 5 ms timer ran ${ticks} times in ${Math.round(elapsed)} ms`);
});

test('at most `concurrency` checks run at once, the rest wait, and beyond the waiting limit it is busy', async () => {
  let running = 0, peak = 0;
  const gate: Array<() => void> = [];
  const hasher = new PasswordHasher({ concurrency: 2, maxWaiting: 3, derive: async () => {
    running++; peak = Math.max(peak, running);
    await new Promise<void>((done) => gate.push(done));
    running--;
    return Buffer.alloc(64);
  } });
  const checks = Array.from({ length: 5 }, () => hasher.hash('x'.repeat(12)));
  await delay(10);
  assert.deepEqual(hasher.load, { running: 2, waiting: 3 });
  await assert.rejects(hasher.hash('one too many'), PasswordBusyError);
  while (gate.length || hasher.load.running) { gate.shift()?.(); await delay(1); }
  await Promise.all(checks);
  assert.equal(peak, 2);
  assert.deepEqual(hasher.load, { running: 0, waiting: 0 });
});

test('settings from the environment are checked', () => {
  assert.equal(passwordHasherFromEnv({ JOBPILOT_PASSWORD_CHECKS_AT_ONCE: '3' }).maxWaiting, 600);
  assert.equal(passwordHasherFromEnv({ JOBPILOT_PASSWORD_CHECKS_AT_ONCE: '3', JOBPILOT_PASSWORD_CHECKS_WAITING: '10' }).maxWaiting, 10);
  assert.throws(() => passwordHasherFromEnv({ JOBPILOT_PASSWORD_CHECKS_AT_ONCE: '0' }), /1 to 64/);
  assert.throws(() => passwordHasherFromEnv({ JOBPILOT_PASSWORD_CHECKS_WAITING: 'lots' }), /0 to 100000/);
});

test('sign-in limits: generous per address, tight per email; email keys are hashed and case-insensitive', () => {
  for (const limit of Object.values(SIGN_IN_LIMITS)) assert.ok(limit.perAddress >= 10 * limit.perEmail);
  assert.equal(emailLimitKey('login', ' Ada@Example.com '), emailLimitKey('login', 'ada@example.com'));
  assert.notEqual(emailLimitKey('login', 'ada@example.com'), emailLimitKey('register', 'ada@example.com'));
  assert.doesNotMatch(emailLimitKey('login', 'ada@example.com'), /ada|example/);
  assert.equal(emailLimitKey('login', 42), emailLimitKey('login', ''));
  assert.equal(networkOf('203.0.113.7'), '203.0.113.7');
  assert.equal(networkOf('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
  assert.equal(networkOf('2001:0DB8:1:2:3:4:5:6'), '2001:db8:1:2::/64', 'one IPv6 connection is one network');
  assert.equal(networkOf('2001:db8::1'), '2001:db8:0:0::/64');
  assert.notEqual(networkOf('2001:db8:1:3::1'), networkOf('2001:db8:1:2::1'));
});
