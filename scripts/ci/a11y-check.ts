/**
 * Accessibility check (docs/operations/security-checks.md#accessibility): axe-core in Chromium against the pages
 * people use, signed out and signed in. Fails on "serious" or "critical" WCAG 2.2 A/AA violations; lists the rest.
 *
 *   JOBPILOT_CHECK_BASE_URL=http://localhost:3000 JOBPILOT_CHECK_EMAIL=… JOBPILOT_CHECK_PASSWORD=… \
 *     node --experimental-strip-types scripts/ci/a11y-check.ts
 *
 * Automated checks find roughly a third of accessibility problems; keyboard and screen-reader passes still matter.
 */
import { writeFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { chromium } from 'playwright';

const base = (process.env.JOBPILOT_CHECK_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const email = process.env.JOBPILOT_CHECK_EMAIL;
const password = process.env.JOBPILOT_CHECK_PASSWORD;

const PUBLIC = ['/login', '/signup', '/reset-password', '/verify-email', '/privacy', '/terms'];
// The admin pages are checked with data when the check account is an admin (as in CI), else as the "admins only" message.
const SIGNED_IN = ['/dashboard', '/queue', '/applications', '/form-fills', '/automation', '/automation/agents', '/jobs', '/jobs?view=recommended', '/jobs/chat', '/resume', '/resume/experience', '/resume/skills', '/resume/cv', '/resume/check', '/account', '/account/ai', '/account/connections', '/account/data', '/launch',
  '/admin', '/admin/queues', '/admin/users', '/admin/results', '/admin/sources', '/admin/agents', '/admin/accounts', '/admin/audit'];
const BLOCKING = new Set(['serious', 'critical']);

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });
const context = await browser.newContext();
type Finding = { page: string; id: string; impact: string; help: string; nodes: string[] };
const findings: Finding[] = [];

async function check(path: string) {
  const page = await context.newPage();
  const response = await page.goto(`${base}${path}`, { waitUntil: 'networkidle' });
  if (!response || response.status() >= 400) throw new Error(`${path} answered ${response?.status()}`);
  if (SIGNED_IN.includes(path) && new URL(page.url()).pathname === '/login') throw new Error(`${path} sent us to /login: sign-in did not work`);
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  for (const violation of result.violations) {
    findings.push({ page: path, id: violation.id, impact: violation.impact ?? 'unknown', help: violation.help,
      nodes: violation.nodes.slice(0, 5).map((node) => node.target.join(' ')) });
  }
  await page.close();
}

for (const path of PUBLIC) await check(path);
if (email && password) {
  // Sign in through the API (the same request the login form makes); the session cookie lands in this context.
  const login = await context.request.post(`${base}/api/v1/auth/login`, { data: { email, password }, headers: { origin: base } });
  if (!login.ok()) throw new Error(`Sign-in failed: ${login.status()} ${(await login.text()).slice(0, 200)}`);
  for (const path of SIGNED_IN) await check(path);
} else {
  console.warn('JOBPILOT_CHECK_EMAIL/PASSWORD not set: signed-in pages skipped.');
}
await browser.close();

writeFileSync('a11y-report.json', JSON.stringify(findings, null, 2));
const blocking = findings.filter((finding) => BLOCKING.has(finding.impact));
for (const finding of findings) {
  console.log(`${BLOCKING.has(finding.impact) ? 'FAIL' : 'note'} ${finding.impact.padEnd(8)} ${finding.page.padEnd(24)} ${finding.id}: ${finding.help}\n      ${finding.nodes.join('\n      ')}`);
}
console.log(`\n${findings.length} finding(s), ${blocking.length} blocking (serious/critical). Report: a11y-report.json`);
process.exitCode = blocking.length ? 1 : 0;
