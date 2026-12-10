import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * deploy/setup.sh against a copy of deploy/, with stand-in `docker` and `curl` commands that log what they were
 * asked to do. Answers come from environment variables (the script's non-interactive mode).
 */
function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'jobpilot-setup-'));
  cpSync('deploy', join(root, 'deploy'), { recursive: true, filter: (path) => !/\.env(\.backup|\.production)?$|\/secrets/.test(path) });
  writeFileSync(join(root, 'deploy/.env.production'), [
    'APP_ORIGIN=https://203-0-113-5.sslip.io', 'SMTP_HOST=smtp.gmail.com', 'SMTP_PORT=587', 'SMTP_USER=jobs@example.com',
    'SMTP_PASSWORD=abcdabcdabcdabcd', 'EMAIL_FROM=JobPilot <jobs@example.com>', 'JOBPILOT_DATA_ENCRYPTION_KEY=k', '# JOBPILOT_HEARTBEAT_URL_WORKER=', '',
  ].join('\n'), { mode: 0o600 });
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const log = join(root, 'calls.log');
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "docker $*" >> "${log}"\ncase "$*" in *"backup now"*) echo '{"event":"backup_done","snapshot":"abc"}' ;; *"backup drill"*) echo '{"event":"drill_passed"}' ;; esac\nexit 0\n`);
  writeFileSync(join(bin, 'curl'), `#!/bin/sh\necho "curl $*" >> "${log}"\ncase "$*" in
  *getMe*) echo '{"ok":true,"result":{"id":1,"is_bot":true,"username":"jobpilot_alerts_bot"}}' ;;
  *getUpdates*) echo '{"ok":true,"result":[{"update_id":1,"message":{"chat":{"id":-1001234567,"title":"Ops"}}}]}' ;;
  *) echo ok ;;
esac\n`);
  chmodSync(join(bin, 'docker'), 0o755); chmodSync(join(bin, 'curl'), 0o755);
  return { root, bin, log };
}

const ANSWERS = {
  JOBPILOT_OPERATOR_NAME: "Chinedu O'Neil Ventures", JOBPILOT_PRIVACY_EMAIL: 'privacy@example.com', JOBPILOT_OPERATOR_ADDRESS: 'Flat #3, 1 Marina, Lagos',
  R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef', R2_BUCKET: 'jobpilot-backups', AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 'secret/with+chars=',
  JOBPILOT_HEARTBEAT_URL_WORKER: 'https://hc-ping.com/w', JOBPILOT_HEARTBEAT_URL_COLLECTOR: 'https://hc-ping.com/c', JOBPILOT_HEARTBEAT_URL_BACKUP: 'https://hc-ping.com/b',
  ALERT_TELEGRAM_BOT_TOKEN: '123456789:AAEexampleexampleexampleexample',
};

function run(root: string, bin: string, args: string[], env: Record<string, string>) {
  return spawnSync('bash', [join(root, 'deploy/setup.sh'), ...args], { cwd: root, encoding: 'utf8', input: '',
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, ...env } });
}
const read = (root: string, file: string) => readFileSync(join(root, 'deploy', file), 'utf8');
const value = (text: string, key: string) => text.split('\n').filter((line) => line.startsWith(`${key}=`));

test('writes every settings file once, quoted safely, locked down, and keeps secrets on re-runs', () => {
  const { root, bin } = workspace();
  const first = run(root, bin, ['all'], { ...ANSWERS, JOBPILOT_SETUP_NO_APPLY: '1' });
  assert.equal(first.status, 0, first.stderr + first.stdout);

  const prod = read(root, '.env.production');
  assert.deepEqual(value(prod, 'JOBPILOT_OPERATOR_NAME'), ["JOBPILOT_OPERATOR_NAME='Chinedu O’Neil Ventures'"], 'apostrophe made safe, spaces quoted');
  assert.deepEqual(value(prod, 'JOBPILOT_OPERATOR_ADDRESS'), ["JOBPILOT_OPERATOR_ADDRESS='Flat #3, 1 Marina, Lagos'"]);
  assert.deepEqual(value(prod, 'JOBPILOT_HEARTBEAT_URL_WORKER'), ['JOBPILOT_HEARTBEAT_URL_WORKER=https://hc-ping.com/w'], 'the commented example line was replaced, not duplicated');
  assert.ok(!prod.includes('# JOBPILOT_HEARTBEAT_URL_WORKER'));
  assert.deepEqual(value(prod, 'BACKUP_KEEP_MONTHLY'), ['BACKUP_KEEP_MONTHLY=6'], 'the privacy policy figure matches the backup retention');
  assert.deepEqual(value(prod, 'EMAIL_FROM'), ['EMAIL_FROM=JobPilot <jobs@example.com>'], 'existing lines untouched');

  const backup = read(root, '.env.backup');
  assert.deepEqual(value(backup, 'RESTIC_REPOSITORY'), ['RESTIC_REPOSITORY=s3:https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/jobpilot-backups']);
  assert.deepEqual(value(backup, 'JOBPILOT_HEARTBEAT_URL_BACKUP'), ['JOBPILOT_HEARTBEAT_URL_BACKUP=https://hc-ping.com/b'], 'the backup ping goes to the backup container only');
  const password = value(backup, 'RESTIC_PASSWORD')[0];
  assert.match(password, /^RESTIC_PASSWORD=.{40,}$/);
  assert.ok(!first.stdout.includes('secret/with+chars='), 'typed secrets are never printed');

  const monitoring = read(root, 'monitoring/.env');
  const token = value(prod, 'JOBPILOT_METRICS_TOKEN')[0].split('=')[1];
  assert.equal(token.length, 64);
  assert.deepEqual(value(monitoring, 'JOBPILOT_METRICS_TOKEN'), [`JOBPILOT_METRICS_TOKEN=${token}`], 'the same metrics token on both sides');
  assert.deepEqual(value(monitoring, 'ALERT_TELEGRAM_CHAT_ID'), ['ALERT_TELEGRAM_CHAT_ID=-1001234567'], 'chat found from the message sent to the bot');
  assert.match(read(root, 'monitoring/alertmanager/alertmanager.yml'), /chat_id: -1001234567/, 'monitoring init.sh could read the file');
  for (const file of ['.env.production', '.env.backup', 'monitoring/.env']) assert.equal(statSync(join(root, 'deploy', file)).mode & 0o777, 0o600, file);

  // Second run with no answers: everything kept, nothing duplicated, the backup password NOT rotated.
  const second = run(root, bin, ['all'], { JOBPILOT_SETUP_NO_APPLY: '1' });
  assert.equal(second.status, 0, second.stderr + second.stdout);
  assert.equal(read(root, '.env.production'), prod);
  assert.equal(value(read(root, '.env.backup'), 'RESTIC_PASSWORD')[0], password);
  assert.equal(read(root, 'monitoring/.env'), monitoring);
});

test('refuses bad answers with a clear message', () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ JOBPILOT_PRIVACY_EMAIL: 'not-an-email' }, /must be an email address/],
    [{ R2_ACCOUNT_ID: 'nope' }, /32 characters/],
    [{ JOBPILOT_HEARTBEAT_URL_WORKER: 'http://example.com/ping' }, /must start with https/],
    [{ ALERT_TELEGRAM_BOT_TOKEN: 'garbage' }, /bot token/],
  ];
  for (const [override, message] of cases) {
    const { root, bin } = workspace();
    const result = run(root, bin, ['all'], { ...ANSWERS, ...override, JOBPILOT_SETUP_NO_APPLY: '1' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  }
  const { root, bin } = workspace();
  const missing = run(root, bin, ['legal'], { JOBPILOT_SETUP_NO_APPLY: '1' });
  assert.match(missing.stderr, /Set JOBPILOT_OPERATOR_NAME/, 'no terminal and no answer: says which variable to set');
  const noInit = spawnSync('bash', ['deploy/setup.sh'], { encoding: 'utf8', input: '', cwd: mkdtempSync(join(tmpdir(), 'x-')), env: { PATH: process.env.PATH } });
  assert.ok(noInit.status !== 0);
});

test('applies in order: restart, first backup, drill, monitoring, an end-to-end test alert', () => {
  const { root, bin, log } = workspace();
  const result = run(root, bin, ['all'], ANSWERS);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const calls = readFileSync(log, 'utf8').split('\n').filter((line) => /^docker .*(up -d|backup|ready)|^curl .*9093/.test(line));
  const order = ['up -d --build', '/ready', 'backup now', 'backup drill', 'monitoring/compose.yml --env-file', '9093/-/ready', '9093/api/v2/alerts'];
  let at = -1;
  for (const step of order) {
    const index = calls.findIndex((line, i) => i > at && line.includes(step));
    assert.ok(index > at, `"${step}" missing or out of order in:\n${calls.join('\n')}`);
    at = index;
  }
  assert.match(readFileSync(log, 'utf8'), /JobPilotSetupTest/);
  assert.match(result.stdout, /drill_passed/);
  assert.match(result.stdout, /Keep in your password manager/);
  assert.ok(existsSync(join(root, 'deploy/monitoring/secrets/metrics-token')));
});
