import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { signUp, startApi } from './support/start-api.ts';
import { toPdf } from '../packages/documents/src/document-export.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';

const RESUME = {
  basics: { name: 'Ada Okafor', label: 'Backend Engineer', email: 'ada.okafor@example.com', phone: '+234 801 234 5678', location: { city: 'Lagos', countryCode: 'NG' },
    summary: 'Backend engineer building settlement APIs in TypeScript and Node.js for payments teams across Africa.' },
  work: [{ name: 'Paystack', position: 'Software Engineer', startDate: '2022-01', highlights: ['Built settlement APIs handling 2M transfers a month', 'Responsible for payout workers'] }],
  education: [{ institution: 'University of Lagos', area: 'Computer Science', studyType: 'B.Sc.', endDate: '2020' }],
  skills: [{ name: 'Backend', keywords: ['TypeScript', 'Node.js', 'Postgres'] }],
};

test('the CV check over HTTP: score with edit links, the match with a job, and what an ATS reads from each file', { timeout: 120_000 }, async (t) => {
  const api = await startApi();
  t.after(() => api.stop());
  const ada = await signUp(api.base, 'cv-check-ada@example.com');
  const bo = await signUp(api.base, 'cv-check-bo@example.com');
  const call = (cookie: string, method: string, path: string, body?: unknown) => fetch(`${api.base}${path}`, {
    method, headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  assert.equal((await call(ada, 'GET', '/api/v1/cv-check')).status, 409, 'nothing to check before a resume');
  assert.equal((await call(ada, 'PUT', '/api/v1/resume', { resume: RESUME, expectedVersion: 0 })).status, 200);

  const checked = await call(ada, 'GET', '/api/v1/cv-check');
  assert.equal(checked.status, 200);
  const check = (await checked.json() as { data: { score: number; level: string; checks: Array<{ id: string; issues: Array<{ path: string; edit: string }> }> } }).data;
  assert.ok(check.score > 40 && check.score < 95, `score ${check.score}`);
  assert.equal(check.level, 'MID');
  const verbs = check.checks.find((item) => item.id === 'verbs')!;
  assert.deepEqual(verbs.issues.map((issue) => [issue.path, issue.edit]), [['work.0.highlights.1', '/resume/experience#work-0']], '"Responsible for" flagged, with its edit link');

  // A job from the listings: its required skills, and what the CV lacks.
  const store = new SqliteStore(api.dbPath);
  t.after(() => store.close());
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('s','S','https://example.com/feed','Public API','https://example.com/terms',$1,'S','["example.com"]',1,$1,$1)`, [now]);
  await store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,first_seen_at,last_seen_at,content_hash,dedupe_key)
    VALUES ('job-1','s','1','Backend Engineer','Acme','Remote - Nigeria','REMOTE',$1,'https://example.com/1','https://example.com/1',$2,$2,'h','acme|backend')`,
    ['Requirements:\n- TypeScript and Node.js\n- PostgreSQL\n- Docker\nNice to have:\n- Kafka', now]);
  const match = await call(ada, 'GET', '/api/v1/cv-check/job?jobId=job-1');
  assert.equal(match.status, 200);
  const relevancy = (await match.json() as { data: { score: number; missing: { required: string[]; preferred: string[] }; job: { company: string } } }).data;
  assert.deepEqual(relevancy.missing, { required: ['docker'], preferred: ['kafka'] });
  assert.equal(relevancy.job.company, 'Acme');
  assert.equal((await call(ada, 'GET', '/api/v1/cv-check/job?jobId=nope')).status, 404);
  assert.equal((await call(ada, 'GET', '/api/v1/cv-check/job')).status, 400);

  // What a parser reads: the CV JobPilot attaches, then an uploaded file laid out differently.
  const generated = await call(ada, 'POST', '/api/v1/cv-check/ats', {});
  assert.equal(generated.status, 200, await generated.clone().text());
  const read = (await generated.json() as { data: { source: string; score: number; text: string } }).data;
  assert.equal(read.source, 'GENERATED');
  assert.equal(read.score, 100, 'the CV JobPilot makes reads back fully');
  assert.match(read.text, /^Ada Okafor\n/);

  const upload = await fetch(`${api.base}/api/v1/profile/cv`, { method: 'POST', headers: { cookie: ada, origin: api.base, 'content-type': 'application/pdf', 'x-file-name': 'Ada CV.pdf' },
    body: new Uint8Array(toPdf('Ada Okafor\nada.okafor@example.com\n\nEXPERIENCE\nSoftware Engineer | Paystack 2022 - Present\n- Built settlement APIs\n\nSKILLS\nTypeScript')) });
  assert.equal(upload.status, 201);
  const cvId = (await upload.json() as { data: { id: string } }).data.id;
  const uploaded = (await (await call(ada, 'POST', '/api/v1/cv-check/ats', { cvId })).json() as { data: { source: string; fileName: string; items: Array<{ label: string; ok: boolean }> } }).data;
  assert.equal(uploaded.source, 'UPLOADED');
  assert.equal(uploaded.fileName, 'Ada CV.pdf');
  const missing = uploaded.items.filter((item) => !item.ok).map((item) => item.label);
  assert.ok(missing.includes('Phone') && missing.includes('Education heading'), `the file lacks what the resume has: ${missing.join(', ')}`);
  assert.equal((await call(bo, 'POST', '/api/v1/cv-check/ats', { cvId })).status, 409, 'Bo has no resume: nothing is read');
  assert.equal((await call(ada, 'POST', '/api/v1/cv-check/ats', { cvId: '../etc' })).status, 400);

  // AutoFix: with no AI model on this server, the rules-only fix; saved only on accept, and only over what was seen.
  const proposal = await call(ada, 'POST', '/api/v1/cv-check/autofix', { path: 'work.0.highlights.1', answer: 'for 4 countries' });
  assert.equal(proposal.status, 200);
  const fix = (await proposal.json() as { data: { method: string; original: string; proposed: string; version: number; note: string } }).data;
  assert.deepEqual([fix.method, fix.original, fix.proposed], ['RULES', 'Responsible for payout workers', 'Responsible for payout workers, for 4 countries']);
  assert.match(fix.note, /AI drafting is off/, 'new accounts have AI drafting off until they turn it on');
  assert.equal((await (await call(ada, 'GET', '/api/v1/resume')).json() as { data: { version: number } }).data.version, fix.version, 'proposing saved nothing');
  const accepted = await call(ada, 'POST', '/api/v1/cv-check/autofix/apply', { path: 'work.0.highlights.1', original: fix.original, text: 'Ran payout workers for 4 countries', version: fix.version });
  assert.equal(accepted.status, 200);
  const stored = (await (await call(ada, 'GET', '/api/v1/resume')).json() as { data: { resume: typeof RESUME; version: number } }).data;
  assert.equal(stored.resume.work[0]!.highlights[1], 'Ran payout workers for 4 countries');
  assert.equal(stored.version, fix.version + 1);
  assert.equal((await call(ada, 'POST', '/api/v1/cv-check/autofix/apply', { path: 'work.0.highlights.1', original: fix.original, text: 'x', version: fix.version })).status, 409, 'stale');
  assert.equal((await call(ada, 'POST', '/api/v1/cv-check/autofix', { path: 'basics.email' })).status, 400);
  assert.equal((await call(bo, 'POST', '/api/v1/cv-check/autofix', { path: 'work.0.highlights.0' })).status, 409, 'Bo has no resume');

  // The page and its script.
  const page = await (await fetch(`${api.base}/resume/check`, { headers: { cookie: ada } })).text();
  assert.match(page, /id="check-score"/);
  assert.match(page, /href="\/resume\/check"[^>]*aria-current="page"|aria-current="page"[^>]*href="\/resume\/check"/, 'the CV check tab is shown as current');
  const lower = page.toLowerCase();
  const at = page.indexOf('/api/v1/cv-check/ats');
  const open = lower.lastIndexOf('<script', at);
  new Script(page.slice(page.indexOf('>', open) + 1, lower.indexOf('</script', at))); // throws on a syntax error
});
