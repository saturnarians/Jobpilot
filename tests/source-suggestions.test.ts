import test from 'node:test';
import assert from 'node:assert/strict';
import { boardFromJobUrl } from '../packages/contracts/src/job-board-link.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { MAX_SUGGESTIONS, SourceSuggestions, SuggestionError } from '../packages/persistence/src/source-suggestions.ts';
import { RemoteApplyService } from '../packages/remote-apply/src/remote-apply-service.ts';

const board = (url: string) => {
  const link = boardFromJobUrl(url);
  return link.kind === 'BOARD' ? `${link.provider}:${link.region ?? ''}:${link.board}` : link.kind === 'SITE' ? `site:${link.host}` : link.kind;
};

test('a pasted job link names the company board it belongs to', () => {
  assert.equal(board('https://boards.greenhouse.io/acme/jobs/123'), 'greenhouse::acme');
  assert.equal(board('https://job-boards.greenhouse.io/acme/jobs/123?gh_src=x'), 'greenhouse::acme');
  assert.equal(board('https://boards.greenhouse.io/embed/job_board?for=acme'), 'greenhouse::acme');
  assert.equal(board('https://jobs.lever.co/acme/5f2c-uuid/apply'), 'lever::acme');
  assert.equal(board('https://jobs.eu.lever.co/acme/5f2c-uuid'), 'lever:eu:acme');
  assert.equal(board('https://jobs.ashbyhq.com/Acme%20Labs/123'), 'site:jobs.ashbyhq.com', 'a space is not a board name');
  assert.equal(board('https://jobs.ashbyhq.com/acme-labs/123'), 'ashby::acme-labs');
  assert.equal(board('https://jobs.smartrecruiters.com/BoschGroup/7430-engineer'), 'smartrecruiters::BoschGroup', 'case kept: SmartRecruiters ids are case-sensitive');
  assert.equal(board('https://acme.jobs.personio.de/job/42'), 'personio::acme');
  assert.equal(board('https://acme.breezy.hr/p/abc-engineer'), 'breezy::acme');
  assert.equal(board('https://acme.bamboohr.com/careers/12'), 'bamboohr::acme');
  assert.equal(board('https://acme.recruitee.com/o/engineer'), 'recruitee::acme');
  // The vendor's own site, or a link with no board in it, is just a site.
  assert.equal(board('https://www.breezy.hr/pricing'), 'site:www.breezy.hr');
  assert.equal(board('https://boards.greenhouse.io/'), 'site:boards.greenhouse.io');
  assert.equal(board('https://careers.paystack.com/jobs/123?ref=telegram'), 'site:careers.paystack.com', 'only the host is kept');
});

test('sites that forbid collection, or give no third-party terms, are never suggested; non-public URLs are refused', () => {
  for (const url of ['https://www.linkedin.com/jobs/view/1', 'https://ng.linkedin.com/jobs/view/1', 'https://ng.indeed.com/viewjob?jk=1',
    'https://www.indeed.co.uk/viewjob?jk=1', 'https://www.glassdoor.co.in/job-listing/x', 'https://acme.wd5.myworkdayjobs.com/en-US/careers/job/1',
    'https://t.me/somegroup/12', 'https://bit.ly/abc']) {
    assert.equal(boardFromJobUrl(url).kind, 'EXCLUDED', url);
  }
  for (const url of ['http://jobs.lever.co/acme/1', 'https://10.0.0.5/jobs', 'https://localhost/jobs', 'https://jobs.lever.co:8443/acme',
    'https://user:pw@jobs.lever.co/acme', 'https://[::1]/x', 'not a url', 'https://intranet/jobs']) {
    assert.equal(boardFromJobUrl(url).kind, 'INVALID', url);
  }
});

function seededStore(): SqliteStore {
  const store = new SqliteStore(':memory:');
  const now = '2026-12-14T10:00:00Z';
  store.db.prepare(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('greenhouse-stripe','Stripe','https://boards-api.greenhouse.io/v1/boards/stripe/jobs','Public API','https://example.com/terms',?,'Stripe','["boards-api.greenhouse.io"]',1,?,?)`).run(now, now, now);
  return store;
}

test('suggesting: a new board waits for the collector, a site waits for an operator, a listed board is skipped; who pasted is never stored', async () => {
  const store = seededStore();
  const suggestions = new SourceSuggestions(store, () => new Date('2026-12-14T10:00:00Z'));
  assert.equal(await suggestions.suggest('https://jobs.lever.co/acme/1'), 'SUGGESTED');
  assert.equal(await suggestions.suggest('https://jobs.lever.co/ACME/2'), 'SEEN_BEFORE', 'board names are matched without case');
  assert.equal(await suggestions.suggest('https://boards.greenhouse.io/Stripe/jobs/9'), 'ALREADY_LISTED');
  assert.equal(await suggestions.suggest('https://careers.paystack.com/jobs/1'), 'SUGGESTED');
  assert.equal(await suggestions.suggest('https://www.linkedin.com/jobs/view/1'), 'EXCLUDED');
  assert.equal(await suggestions.suggest('http://example.com'), 'INVALID');

  const items = await suggestions.list();
  assert.deepEqual(items.map((item) => [item.key, item.status, item.timesSuggested]),
    [['host:careers.paystack.com', 'NEEDS_REVIEW', 1], ['lever::acme', 'PENDING_CHECK', 2]], 'review items first');
  const columns = (store.db.prepare('PRAGMA table_info(job_source_suggestions)').all() as Array<{ name: string }>).map((column) => column.name);
  assert.ok(!columns.some((name) => /user|tenant|email|url/.test(name)), `no column can say who pasted or what exactly: ${columns}`);
  assert.deepEqual(await suggestions.counts(), { NEEDS_REVIEW: 1, PENDING_CHECK: 1 });
});

test('operator decisions: approve a board, refuse to approve a bare site, reject an added source and take its jobs down', async () => {
  const store = seededStore();
  const suggestions = new SourceSuggestions(store, () => new Date('2026-12-14T10:00:00Z'));
  await suggestions.suggest('https://acme.breezy.hr/p/1');
  await suggestions.suggest('https://careers.paystack.com/jobs/1');
  await suggestions.suggest('https://jobs.ashbyhq.com/beta/1');

  await assert.rejects(suggestions.approve('breezy::acme', 'cli:ops'), SuggestionError, 'only boards waiting for review');
  store.db.prepare("UPDATE job_source_suggestions SET status='NEEDS_REVIEW', next_check_at=NULL WHERE key='breezy::acme'").run();
  const approved = await suggestions.approve('breezy::acme', 'cli:ops', 'read the terms');
  assert.equal(approved.status, 'APPROVED');
  assert.equal(approved.decidedBy, 'cli:ops');
  await assert.rejects(suggestions.approve('host:careers.paystack.com', 'cli:ops'), /no job board JobPilot can read/);
  await assert.rejects(suggestions.approve('nope', 'cli:ops'), /No suggested source/);

  // The collector added Beta's board and collected a job; rejecting it stops collection and hides the job now.
  const now = '2026-12-14T10:00:00Z';
  store.db.prepare("UPDATE job_source_suggestions SET status='ADDED', source_id='ashby-beta', jobs_found=1 WHERE key='ashby::beta'").run();
  store.db.prepare(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('ashby-beta','Beta','https://api.ashbyhq.com/posting-api/job-board/beta','Public API','Beta','["api.ashbyhq.com"]',1,?,?)`).run(now, now);
  store.db.prepare(`INSERT INTO jobs(id,source_id,external_id,title,company,apply_url,source_url,first_seen_at,last_seen_at,content_hash)
    VALUES('j1','ashby-beta','1','Engineer','Beta','https://jobs.ashbyhq.com/beta/1','https://jobs.ashbyhq.com/beta/1',?,?,'h')`).run(now, now);
  const rejected = await suggestions.reject('ashby::beta', 'cli:ops', 'not a real employer');
  assert.equal(rejected.status, 'REJECTED');
  assert.equal((store.db.prepare("SELECT enabled FROM job_sources WHERE id='ashby-beta'").get() as { enabled: number }).enabled, 0);
  assert.equal((store.db.prepare("SELECT active FROM jobs WHERE id='j1'").get() as { active: number }).active, 0);
  assert.equal(await suggestions.suggest('https://jobs.ashbyhq.com/beta/2'), 'ALREADY_LISTED', 'its source row stays, switched off');
  assert.equal((await suggestions.list({ status: 'REJECTED' }))[0]?.key, 'ashby::beta', 'pasting again never undoes a rejection');
});

test('a missing board is checked again only if people still paste it a month later; the table has a ceiling', async () => {
  const store = seededStore();
  let now = new Date('2026-12-14T10:00:00Z');
  const suggestions = new SourceSuggestions(store, () => now);
  await suggestions.suggest('https://jobs.lever.co/gone/1');
  store.db.prepare("UPDATE job_source_suggestions SET status='NOT_FOUND', next_check_at=NULL, checked_at=? WHERE key='lever::gone'").run(now.toISOString());
  await suggestions.suggest('https://jobs.lever.co/gone/2');
  assert.equal((await suggestions.list())[0]?.status, 'NOT_FOUND', 'a day later: still missing');
  now = new Date('2027-01-20T10:00:00Z');
  await suggestions.suggest('https://jobs.lever.co/gone/3');
  const item = (store.db.prepare("SELECT status, next_check_at AS next FROM job_source_suggestions WHERE key='lever::gone'").get() as { status: string; next: string });
  assert.deepEqual(item, { status: 'PENDING_CHECK', next: now.toISOString() });

  const insert = store.db.prepare(`INSERT INTO job_source_suggestions (key,host,status,first_suggested_at,last_suggested_at) VALUES (?,?,'NEEDS_REVIEW',?,?)`);
  store.db.exec('BEGIN');
  for (let index = 1; index < MAX_SUGGESTIONS; index += 1) insert.run(`host:site${index}.example`, `site${index}.example`, now.toISOString(), now.toISOString());
  store.db.exec('COMMIT');
  assert.equal(await suggestions.suggest('https://jobs.lever.co/new/1'), 'FULL');
  assert.equal(await suggestions.suggest('https://jobs.lever.co/gone/4'), 'SEEN_BEFORE', 'existing boards still count');
});

test('remote apply suggests the board of a new link, and a suggestion failure never fails the request', async () => {
  const store = new SqliteStore(':memory:');
  const now = '2026-12-14T10:00:00Z';
  store.db.prepare("INSERT INTO tenants(id,name,created_at) VALUES ('t','T',?)").run(now);
  store.db.prepare("INSERT INTO users(id,tenant_id,email,password_hash,created_at) VALUES ('u','t','u@example.com','x',?)").run(now);
  const suggested: string[] = [];
  const failing = new SourceSuggestions(store);
  (failing as unknown as { suggest: () => Promise<never> }).suggest = async () => { throw new Error('disk full'); };
  const make = (suggestSource: (url: string) => Promise<void>) => new RemoteApplyService(store, {
    instantApply: {} as never, candidateProfiles: {} as never, prefill: {} as never, billing: {} as never,
    submitEnabledFor: () => false, userAllowsApprovedSubmit: async () => false, suggestSource,
  });
  const first = await make(async (url) => { suggested.push(url); }).create('u', 't', { channel: 'mcp', url: 'https://jobs.lever.co/acme/1' });
  assert.equal(first.created, true);
  const again = await make(async (url) => { suggested.push(url); }).create('u', 't', { channel: 'mcp', url: 'https://jobs.lever.co/acme/1' });
  assert.equal(again.created, false);
  assert.deepEqual(suggested, ['https://jobs.lever.co/acme/1'], 'only a new request suggests');
  const quiet = await make((url) => failing.suggestQuietly(url)).create('u', 't', { channel: 'mcp', url: 'https://jobs.lever.co/beta/1' });
  assert.equal(quiet.created, true);
});
