import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApi } from './support/start-api.ts';

test('pages link the hashed stylesheet; it is served cached, revalidatable, and includes the override', async (t) => {
  const override = join(mkdtempSync(join(tmpdir(), 'jobpilot-brand-')), 'brand.css');
  writeFileSync(override, ':root { --jp-color-accent: #ff7a00; }');
  const api = await startApi({ JOBPILOT_THEME_CSS: override });
  t.after(() => api.stop());

  const page = await fetch(`${api.base}/login`);
  assert.match(page.headers.get('content-security-policy') ?? '', /style-src 'self';/);
  assert.doesNotMatch(page.headers.get('content-security-policy') ?? '', /unsafe-inline/);
  const href = (await page.text()).match(/<link rel="stylesheet" href="([^"]+)">/)?.[1];
  assert.match(href ?? '', /^\/assets\/jobpilot\.css\?v=[0-9a-f]{16}$/);

  const css = await fetch(`${api.base}${href}`);
  assert.equal(css.status, 200);
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal(css.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const body = await css.text();
  assert.ok(body.lastIndexOf('--jp-color-accent: #ff7a00') > body.indexOf('--jp-color-accent: #b28aff'));

  const stale = await fetch(`${api.base}/assets/jobpilot.css?v=old`);
  assert.equal(stale.headers.get('cache-control'), 'no-cache', 'an outdated version is never cached as immutable');
  const revalidated = await fetch(`${api.base}${href}`, { headers: { 'if-none-match': css.headers.get('etag')! } });
  assert.equal(revalidated.status, 304);
});
