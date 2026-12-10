import test from 'node:test';
import assert from 'node:assert/strict';
import { readReplayConfig, replayLoader, replayMarkup } from '../apps/api/src/http/replay.ts';
import { processorsFromEnv, renderLegal } from '../packages/legal/src/legal.ts';

const KEY = 'phc_testprojectkey0123456789abcdefghij';

test('replay settings: off without a key; key and host are checked', () => {
  assert.equal(readReplayConfig({}), null);
  assert.deepEqual(replayMarkup(null), { banner: '', footer: '' });
  assert.equal(replayLoader('n', null), '');
  assert.equal(readReplayConfig({ JOBPILOT_POSTHOG_KEY: KEY }, false)?.host, 'https://eu.i.posthog.com', 'EU by default');
  assert.equal(readReplayConfig({ JOBPILOT_POSTHOG_KEY: KEY, JOBPILOT_POSTHOG_HOST: 'https://us.i.posthog.com' }, false)?.host, 'https://us.i.posthog.com');
  assert.throws(() => readReplayConfig({ JOBPILOT_POSTHOG_KEY: 'phx_personal_api_key_is_wrong_here' }, false), /phc_/);
  assert.throws(() => readReplayConfig({ JOBPILOT_POSTHOG_KEY: KEY, JOBPILOT_POSTHOG_HOST: 'http://eu.i.posthog.com' }, false), /https/);
  assert.throws(() => readReplayConfig({ JOBPILOT_POSTHOG_KEY: KEY, JOBPILOT_POSTHOG_HOST: 'https://eu.i.posthog.com/ingest' }, false), /just the host/);
  assert.equal(readReplayConfig({ JOBPILOT_POSTHOG_KEY: KEY, JOBPILOT_POSTHOG_HOST: 'http://127.0.0.1:9' }, false)?.host, 'http://127.0.0.1:9', 'plain http only on this machine');
});

test('replay loader: consent first, everything masked, recording events only, never on admin pages', () => {
  const config = readReplayConfig({ JOBPILOT_POSTHOG_KEY: KEY })!;
  assert.match(config.script!.href, /^\/assets\/replay\.js\?v=[0-9a-f]{16}$/);
  const loader = replayLoader('abc', config);
  assert.doesNotThrow(() => new Function(loader));
  for (const setting of ["maskAllInputs:true", "maskTextSelector:'*'", 'autocapture:false', 'capture_pageview:false', "persistence:'localStorage'", 'disable_external_dependency_loading:true', "read()==='yes'"]) {
    assert.ok(loader.includes(setting), setting);
  }
  assert.ok(loader.includes("location.pathname.indexOf('/admin')===0"));
  assert.ok(!/identify\(/.test(loader), 'never identifies people');
});

test('privacy policy: describes screen recordings only when they are on', () => {
  const off = renderLegal('privacy', {}).html;
  assert.ok(!off.includes('Screen recordings') && off.includes('no advertising or analytics trackers'));
  const env = { JOBPILOT_POSTHOG_KEY: KEY };
  const on = renderLegal('privacy', env).html;
  assert.ok(on.includes('id="screen-recordings"') && on.includes('Allow recordings') && !on.includes('no advertising or analytics trackers'));
  assert.ok(processorsFromEnv(env).some((line) => line.includes('PostHog (eu.i.posthog.com)')));
});
