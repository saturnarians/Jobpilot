import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { InstantApplyError, InstantApplyService } from '../packages/instant-apply/src/instant-apply-service.ts';
import { extractJobPostingFromHtml } from '../packages/extraction/src/job-posting-extractor.ts';
import { validateJobUrl } from '../packages/extraction/src/public-job-fetch.ts';

test('URL policy rejects non-HTTPS, credentials, non-standard ports and local destinations', async () => {
  for (const value of [
    'http://jobs.example.org/role',
    'https://user:password@jobs.example.org/role',
    'https://jobs.example.org:8443/role',
    'https://localhost/role',
    'https://service.local/role',
    'https://127.0.0.1/role',
    'https://[::1]/role',
    'file:///etc/passwd',
  ]) await assert.rejects(validateJobUrl(value));
});

test('public page fetch pins the validated IPv4 address into the HTTPS adapter', async () => {
  const { fetchPublicJobPage } = await import('../packages/extraction/src/public-job-fetch.ts');
  let connectedAddress = '';
  const page = await fetchPublicJobPage('https://jobs.example.org/platform', {
    resolvePublicIpv4: async () => '93.184.216.34',
    requestHtml: async (_url, address) => {
      connectedAddress = address;
      return { status: 200, html: '<html><head><title>Platform Engineer</title></head></html>' };
    },
  });
  assert.equal(connectedAddress, '93.184.216.34');
  assert.match(page.html, /Platform Engineer/);
});

test('public page fetch rejects a DNS rebinding result before opening a connection', async () => {
  const { fetchPublicJobPage } = await import('../packages/extraction/src/public-job-fetch.ts');
  let resolution = 0;
  let connected = false;
  await assert.rejects(fetchPublicJobPage('https://jobs.example.org/platform', {
    resolvePublicIpv4: async () => ++resolution === 1 ? '93.184.216.34' : '10.0.0.8',
    requestHtml: async () => {
      connected = true;
      return { status: 200, html: '<html></html>' };
    },
  }));
  assert.equal(connected, false);
});

test('public page fetch rejects an unsafe redirect before following it', async () => {
  const { fetchPublicJobPage } = await import('../packages/extraction/src/public-job-fetch.ts');
  let requests = 0;
  await assert.rejects(fetchPublicJobPage('https://jobs.example.org/platform', {
    resolvePublicIpv4: async () => '93.184.216.34',
    requestHtml: async () => {
      requests++;
      return { status: 302, location: 'http://127.0.0.1/private', html: '' };
    },
  }));
  assert.equal(requests, 1);
});

test('extractor prefers schema.org JobPosting JSON-LD and normalizes its fields', async () => {
  const html = `<!doctype html><html><head><title>Fallback title</title>
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"JobPosting","title":"Platform Engineer","description":"<p>Build <strong>reliable</strong> systems.</p>","employmentType":"FULL_TIME","datePosted":"2026-11-20","hiringOrganization":{"@type":"Organization","name":"Example Labs"},"jobLocation":{"address":{"addressLocality":"Lagos","addressCountry":"Nigeria"}}}</script>
  </head><body></body></html>`;
  const result = await extractJobPostingFromHtml(html, 'https://jobs.example.org/platform', 'https://jobs.example.org/platform');
  assert.equal(result.method, 'JSON_LD');
  assert.equal(result.job.title, 'Platform Engineer');
  assert.equal(result.job.company, 'Example Labs');
  assert.equal(result.job.location, 'Lagos, Nigeria');
  assert.equal(result.job.description, 'Build reliable systems.');
  assert.equal(result.job.employmentType, 'FULL_TIME');
});

test('extractor resolves @graph employer references and remote applicant locations', async () => {
  const graph = { '@context': 'https://schema.org', '@graph': [
    { '@type': 'WebPage', '@id': 'https://board.example/#page' },
    { '@type': 'Organization', '@id': 'https://board.example/#org-1', name: 'Roundup Technologies Limited' },
    { '@type': 'JobPosting', title: 'Data Collection Officer', hiringOrganization: { '@id': 'https://board.example/#org-1' },
      jobLocationType: 'TELECOMMUTE', applicantLocationRequirements: { '@type': 'Country', name: 'Nigeria' } },
  ] };
  const html = `<title>Data Collection Officer at Roundup | Board</title><script type="application/ld+json">${JSON.stringify(graph)}</script>`;
  const result = await extractJobPostingFromHtml(html, 'https://board.example/job', 'https://board.example/job');
  assert.equal(result.method, 'JSON_LD');
  assert.equal(result.job.title, 'Data Collection Officer');
  assert.equal(result.job.company, 'Roundup Technologies Limited');
  assert.equal(result.job.location, 'Remote (Nigeria)');
});

test('extractor reads requirement bullets and structured education/experience', async () => {
  const posting = { '@type': 'JobPosting', title: 'Data Collection Officer',
    description: '<p><b>Responsibilities:</b></p><ul><li>Attend matches</li></ul><p><strong>Requirements:</strong></p><ul><li>You must understand football well</li><li>Strong attention to detail</li></ul><p><b>Locations:</b> Lagos</p>',
    educationRequirements: { '@type': 'EducationalOccupationalCredential', '@id': 'https://board.example/#/schema/EducationalOccupationalCredential/Diploma' },
    experienceRequirements: { '@type': 'OccupationalExperienceRequirements', monthsOfExperience: 12 } };
  const result = await extractJobPostingFromHtml(`<script type="application/ld+json">${JSON.stringify(posting)}</script>`, 'https://board.example/job');
  assert.deepEqual(result.job.requirements, ['You must understand football well', 'Strong attention to detail', 'Education: Diploma', 'At least 12 months of relevant experience'],
    'responsibilities are not requirements');
  assert.deepEqual((await extractJobPostingFromHtml('<title>No structured data</title>', 'https://board.example/x')).job.requirements, []);
});

test('intake persists a durable job, enforces idempotency and isolates owners', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-instant-apply-'));
  const store = new SqliteStore(join(directory, 'test.sqlite'));
  try {
    const auth = new AuthService(store);
    const first = await auth.register('first@example.test', 'correct-horse-battery-42');
    const second = await auth.register('second@example.test', 'correct-horse-battery-43');
    const extractor = async (sourceUrl: string) => ({
      method: 'JSON_LD' as const,
      contentHash: 'fixture-sha256',
      job: {
        title: 'API Engineer', company: 'Fixture Ltd', location: 'Remote',
        description: 'Build reliable APIs.', employmentType: 'FULL_TIME',
        datePosted: null, sourceUrl, finalUrl: sourceUrl,
      },
    });
    const service = new InstantApplyService(store, {
      validateUrl: async (value) => new URL(value),
      extract: extractor,
    });
    const firstIntake = await service.createIntake(first.userId, first.tenantId, 'https://jobs.example.test/api-engineer', 'intake-1', '1');
    assert.equal(firstIntake.created, true);
    assert.equal(firstIntake.session.status, 'PENDING');
    const duplicate = await service.createIntake(first.userId, first.tenantId, 'https://jobs.example.test/api-engineer', 'intake-1', '1');
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.session.id, firstIntake.session.id);
    await assert.rejects(
      service.createIntake(first.userId, first.tenantId, 'https://jobs.example.test/other-role', 'intake-1', '1'),
      (error: unknown) => error instanceof InstantApplyError && error.code === 'CONFLICT',
    );
    // Simulate a process crash after claiming work; a fresh service instance reclaims the expired lease.
    const expiredLease = new Date(Date.now() - 1_000).toISOString();
    store.db.prepare("UPDATE instant_apply_outbox SET status='PROCESSING',attempts=1,lease_until=? WHERE session_id=?").run(expiredLease, firstIntake.session.id);
    store.db.prepare("UPDATE instant_apply_sessions SET status='PROCESSING' WHERE id=?").run(firstIntake.session.id);
    const restartedWorker = new InstantApplyService(store, {
      validateUrl: async (value) => new URL(value),
      extract: extractor,
    });
    await restartedWorker.processPending();
    const extracted = await restartedWorker.getSession(firstIntake.session.id, first.userId, first.tenantId);
    assert.equal(extracted?.status, 'EXTRACTED');
    assert.equal(extracted?.job?.title, 'API Engineer');
    assert.equal(extracted?.contentHash, 'fixture-sha256');
    assert.equal(await service.getSession(firstIntake.session.id, second.userId, second.tenantId), null);
    assert.equal(store.db.prepare("SELECT status FROM instant_apply_outbox WHERE session_id=?").get(firstIntake.session.id)?.status, 'COMPLETED');
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
