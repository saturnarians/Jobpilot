import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('Manifest V3 opens the JobPilot side panel and reuses the existing capture client', () => {
  const manifest = JSON.parse(readFileSync(new URL('../apps/extension/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.side_panel.default_path, 'sidepanel.html');
  assert.ok(manifest.permissions.includes('sidePanel'));
  assert.equal(manifest.background.service_worker, 'background.js');
  const panel = readFileSync(new URL('../apps/extension/sidepanel.html', import.meta.url), 'utf8');
  assert.match(panel, /sidepanel\.js/);
  const client = readFileSync(new URL('../apps/extension/sidepanel.js', import.meta.url), 'utf8');
  assert.match(client, /import '\.\/popup\.js'/);
});

test('job-site access stays opt-in and limited to named ATS hosts', () => {
  const manifest = JSON.parse(readFileSync(new URL('../apps/extension/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.host_permissions, undefined, 'no site access is granted at install time');
  assert.equal(manifest.content_scripts, undefined, 'nothing runs on pages until the user clicks');
  const ats = manifest.optional_host_permissions.filter((pattern: string) => pattern.startsWith('https://'));
  assert.deepEqual(ats, ['https://boards.greenhouse.io/*', 'https://job-boards.greenhouse.io/*', 'https://jobs.lever.co/*', 'https://jobs.ashbyhq.com/*',
    'https://*.myworkdayjobs.com/*', 'https://*.myworkdaysite.com/*']);
  // Every pattern names one exact host, except Workday: each employer has its own subdomain (acme.wd5.myworkdayjobs.com),
  // so its two documented domains are allowed as wildcards. All of these are optional and asked for on a click.
  const workday = new Set(['https://*.myworkdayjobs.com/*', 'https://*.myworkdaysite.com/*']);
  for (const pattern of manifest.optional_host_permissions) {
    if (!workday.has(pattern)) assert.match(pattern, /^https?:\/\/[a-z0-9.-]+\/\*$/, `${pattern} names one exact host`);
  }
});
