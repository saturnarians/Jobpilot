import { readdir, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';

const required = [
  'README.md', 'PHASES.md', 'memory.md', 'package.json', 'pnpm-workspace.yaml',
  'apps/api/src/server.ts', 'apps/api/src/instant-apply-pages.ts', 'packages/contracts/src/application.ts',
  'packages/extraction/src/public-job-fetch.ts', 'packages/extraction/src/job-posting-extractor.ts',
  'packages/instant-apply/src/instant-apply-service.ts', 'packages/persistence/migrations/005_instant_apply_intake.sql', 'tests/instant-apply.test.ts',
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
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (!pkg.packageManager?.startsWith('pnpm@')) {
    console.error('package.json must declare pnpm as the package manager');
    process.exitCode = 1;
  } else {
    console.log(`Project structure check passed (${required.length} required files; ${pkg.name}@${pkg.version}).`);
  }
}
