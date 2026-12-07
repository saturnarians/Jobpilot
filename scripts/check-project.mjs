import { readdir, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';

const required = [
  'README.md', 'PHASES.md', 'memory.md', 'package.json', 'pnpm-workspace.yaml',
  'apps/extension/manifest.json', 'apps/extension/popup.html', 'apps/extension/popup.css', 'apps/extension/popup.js', 'apps/extension/README.md', 'apps/extension/sidepanel.html', 'apps/extension/sidepanel.css', 'apps/extension/sidepanel.js', 'apps/extension/background.js',
  'packages/identity/src/extension-auth-service.ts', 'packages/candidate-profiles/src/candidate-profile-service.ts', 'packages/persistence/migrations/012_candidate_profiles_and_generation.sql', 'tests/candidate-profiles.test.ts', 'tests/extension-sidepanel.test.ts', 'packages/persistence/migrations/006_extension_authorization.sql',
  'packages/persistence/migrations/007_instant_apply_snapshots.sql', 'tests/extension-auth-and-snapshot.test.ts', 'tests/extension-api.integration.test.ts',
  'apps/api/src/server.ts', 'apps/api/src/composition.ts', 'apps/api/src/routes/context.ts', 'apps/api/src/pages/layout.ts', 'apps/worker/src/main.ts', 'packages/contracts/src/application.ts',
  'packages/extraction/src/public-job-fetch.ts', 'packages/extraction/src/job-posting-extractor.ts',
  'packages/instant-apply/src/instant-apply-service.ts', 'packages/persistence/migrations/005_instant_apply_intake.sql', 'packages/persistence/migrations/017_instant_apply_worker_queue.sql', 'tests/instant-apply.test.ts', 'tests/instant-apply-worker.test.ts',
  'packages/applications/src/application-service.ts', 'packages/identity/src/auth-service.ts',
  'packages/persistence/src/sqlite-store.ts', 'packages/persistence/migrations/001_initial.sql',
  'packages/storage/src/cv-storage.ts', 'docs/phase1-security-review.md', 'docs/job-collection-engine.md', '.env.example',
  'tests/application-service.test.ts', 'tests/identity.test.ts', 'tests/api.integration.test.ts', 'tests/application-persistence.test.ts', 'tests/cv-storage.test.ts',
  'packages/persistence/migrations/002_job_discovery.sql', 'packages/persistence/migrations/003_matching_and_operations.sql', 'packages/matching/src/matching.ts', 'packages/automation/src/adapter-registry.ts', 'services/collector/pyproject.toml',
  'services/collector/jobpilot_collector/runner.py', 'services/collector/jobpilot_collector/models.py',
  'services/collector/jobpilot_collector/store.py', 'tests/collector/test_collector.py', 'tests/matching.test.ts', 'tests/automation.test.ts', 'packages/automation/src/application-settings.ts', 'tests/application-settings.test.ts', 'scripts/jobpilot-cli.mjs', 'scripts/backup-restore-check.mjs', 'scripts/load-smoke.mjs', 'docs/operations/production-runbook.md', 'docs/operations/postgres-migration-plan.md', 'docs/operations/source-review-remotive.md', 'tsconfig.json',
];
const root = new URL('../', import.meta.url).pathname;
const missing = [];
for (const path of required) {
  try { await access(join(root, path)); } catch { missing.push(path); }
}
if (missing.length) {
  console.error(`Missing required project files:\n${missing.map((path) => `- ${path}`).join('\n')}`);
  process.exitCode = 1;
} else {
  const manifest = JSON.parse(await readFile(join(root, 'apps/extension/manifest.json'), 'utf8'));
  const popupSource = await readFile(join(root, 'apps/extension/popup.js'), 'utf8');
  const sidepanelSource = await readFile(join(root, 'apps/extension/sidepanel.js'), 'utf8');
  const requiredPermissions = ['activeTab', 'scripting', 'storage', 'identity', 'sidePanel'];
  if (manifest.manifest_version !== 3 || requiredPermissions.some((permission) => !manifest.permissions.includes(permission))) {
    console.error('The JobPilot extension must use Manifest V3 and the reviewed minimum permissions.');
    process.exitCode = 1;
  }
  if (!sidepanelSource.includes("import './popup.js'")) {
    console.error('The side panel must reuse the existing PKCE/capture client rather than fork authentication.');
    process.exitCode = 1;
  }
  if (!popupSource.includes('chrome.storage.session') || /chrome\.storage\.(local|sync)/.test(popupSource)) {
    console.error('The extension access token must use chrome.storage.session, never local or synced storage.');
    process.exitCode = 1;
  }
  // settings.js keeps non-secret switches (AI drafts on/off) across restarts; it must never hold a token.
  const settingsSource = await readFile(join(root, 'apps/extension/settings.js'), 'utf8');
  if (/token|credential|secret/i.test(settingsSource.replace(/^\s*\/\/.*$/gm, ''))) {
    console.error('apps/extension/settings.js may store only non-secret preferences.');
    process.exitCode = 1;
  }
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (!pkg.packageManager?.startsWith('pnpm@')) {
    console.error('package.json must declare pnpm as the package manager');
    process.exitCode = 1;
  } else {
    console.log(`Project structure check passed (${required.length} required files; ${pkg.name}@${pkg.version}).`);
  }
}
