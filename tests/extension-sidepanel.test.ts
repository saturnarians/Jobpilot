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
