import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { DailyCallBudget, type GenerationRequest } from '../packages/generation/src/text-generation.ts';
import { buildScoringProfile } from '../packages/scoring/src/scoring.ts';
import { findContactsInText, parseOutreach, templateDraft, verifyContacts } from '../packages/outreach/src/contacts.ts';
import { contactQueries, searchFromEnv, type SearchResult } from '../packages/outreach/src/search.ts';
import { fromResultTitle, OutreachError, OutreachService } from '../packages/outreach/src/outreach-service.ts';

const names = (text: string) => findContactsInText(text, 'POSTING', null).map((contact) => [contact.name, contact.title, contact.email]);

test('the posting reader finds people and hiring inboxes, not boilerplate', () => {
  assert.deepEqual(names("In this role you'll report to Ada Obi, Head of Engineering, and work closely with product."), [['Ada Obi', 'Head of Engineering', null]]);
  assert.deepEqual(names('The Hiring Manager: Tunde Bakare (Engineering Manager, Payments).'), [['Tunde Bakare', 'Engineering Manager, Payments', null]]);
  assert.deepEqual(names('Our CTO Grace Hopper built the first compiler.'), [['Grace Hopper', 'CTO', null]]);
  assert.deepEqual(names('Questions? Email jobs@acme.com. Privacy: privacy@acme.com. noreply@acme.com'), [[null, null, 'jobs@acme.com']]);
  for (const text of ['You will report to the Head of Engineering.', 'Equal Opportunity Employer. Remote Work available.', 'Contact our Talent Team for accommodations.']) {
    assert.deepEqual(names(text), [], text);
  }
});

test('anything the model returns must appear in the text', () => {
  const text = 'Meet the team: Ada Obi leads Engineering. Write to careers@acme.com.';
  const verified = verifyContacts(JSON.stringify({ contacts: [
    { name: 'Ada Obi', title: 'Head of Engineering', email: 'ada.obi@acme.com' }, // title and email are not in the text
    { name: 'Invented Person', title: 'CTO' },
    { name: 'Careers', email: 'careers@acme.com' },
  ] }), text, 'PAGE', 'https://acme.com/team');
  assert.deepEqual(verified.map((contact) => [contact.name, contact.title, contact.email]), [['Ada Obi', null, null], [null, null, 'careers@acme.com']]);
  assert.ok(verified.every((contact) => contact.sourceUrl === 'https://acme.com/team' && contact.evidence));
  assert.throws(() => verifyContacts('nope', text, 'PAGE', null));
});

test('search titles: only people at this company, never emails', () => {
  assert.deepEqual(fromResultTitle('Ada Obi - Head of Engineering - Acme | LinkedIn', 'https://www.linkedin.com/in/x', 'acme').map((c) => [c.name, c.title, c.email]),
    [['Ada Obi', 'Head of Engineering', null]]);
  assert.deepEqual(fromResultTitle('Ada Obi - Head of Engineering - Globex | LinkedIn', 'https://x', 'acme'), [], 'another company');
  assert.deepEqual(fromResultTitle('Ada Obi - Software Engineer - Acme', 'https://x', 'acme'), [], 'not someone who hires');
  assert.deepEqual(contactQueries({ title: 'Senior Backend Engineer', company: 'Acme "Inc"' }), ['"Acme Inc" head of engineering OR engineering manager OR director of engineering', '"Acme Inc" founder OR CEO OR CTO']);
  assert.deepEqual(contactQueries({ title: 'x', company: null }), []);
});

test('the three search providers are read the same way, and need their settings', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fake = (payload: unknown) => (async (url: string | URL | Request, init?: RequestInit) => { calls.push({ url: String(url), init }); return new Response(JSON.stringify(payload), { status: 200 }); }) as typeof fetch;
  const searx = searchFromEnv({ JOBPILOT_SEARCH_PROVIDER: 'searxng', JOBPILOT_SEARCH_URL: 'http://127.0.0.1:8888/' }, fake({ results: [{ title: 'A <b>B</b>', url: 'https://a.co', content: 'x' }, { title: 'bad', url: 'ftp://x' }] }))!;
  assert.deepEqual(await searx.search('q', new AbortController().signal), [{ title: 'A B', url: 'https://a.co', snippet: 'x' }]);
  assert.match(calls[0].url, /^http:\/\/127\.0\.0\.1:8888\/search\?format=json/);
  const tavily = searchFromEnv({ JOBPILOT_SEARCH_PROVIDER: 'tavily', JOBPILOT_SEARCH_API_KEY: 'k' }, fake({ results: [{ title: 'T', url: 'https://t.co', content: 's' }] }))!;
  assert.equal((await tavily.search('q', new AbortController().signal))[0].snippet, 's');
  assert.equal((calls[1].init?.headers as Record<string, string>).authorization, 'Bearer k');
  const brave = searchFromEnv({ JOBPILOT_SEARCH_PROVIDER: 'brave', JOBPILOT_SEARCH_API_KEY: 'k' }, fake({ web: { results: [{ title: 'Br', url: 'https://b.co', description: 'd' }] } }))!;
  assert.equal((await brave.search('q', new AbortController().signal))[0].snippet, 'd');
  assert.equal(searchFromEnv({}), null);
  assert.throws(() => searchFromEnv({ JOBPILOT_SEARCH_PROVIDER: 'tavily' }), /API_KEY/);
  assert.throws(() => searchFromEnv({ JOBPILOT_SEARCH_PROVIDER: 'google', JOBPILOT_SEARCH_API_KEY: 'k' }), /searxng, tavily or brave/);
});

test('drafts: "[name]" when nobody is chosen; model drafts must be addressed right and contain no links', () => {
  const profile = buildScoringProfile({ basics: { label: 'Backend Engineer' }, skills: [{ name: 'TypeScript', keywords: ['PostgreSQL'] }] } as never);
  const job = { title: 'Backend Engineer', company: 'Acme', description: '' };
  assert.match(templateDraft(profile, job, null), /^Hi \[name\],/);
  assert.match(templateDraft(profile, job, { name: 'Ada Obi' }), /^Hi Ada,/);
  const good = 'Hi Ada,\n\nI have just applied for the Backend Engineer role at Acme. I build payment APIs in TypeScript and PostgreSQL, and the team\'s focus on reliability is exactly the work I enjoy. Would you be open to a short chat about the team? Thank you for your time.\n\nBest regards';
  assert.equal(parseOutreach(JSON.stringify({ message: good }), { name: 'Ada Obi' }), good);
  assert.throws(() => parseOutreach(JSON.stringify({ message: good.replace('Hi Ada', 'Hi Grace') }), { name: 'Ada Obi' }), /addressed/);
  assert.throws(() => parseOutreach(JSON.stringify({ message: `${good} See https://my.site` }), { name: 'Ada Obi' }), /link/);
  assert.throws(() => parseOutreach(JSON.stringify({ message: 'Hi Ada, hire me.' }), { name: 'Ada Obi' }), /length/);
});

// ---- Service ------------------------------------------------------------------------------------------------------

async function setup(options: { search?: SearchResult[]; page?: { finalUrl: string; text: string }; model?: (request: GenerationRequest) => string } = {}) {
  const store = new SqliteStore(':memory:');
  const { userId, tenantId } = await new AuthService(store).register('ada@example.com', 'correct horse battery staple');
  const sessionId = randomUUID();
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO instant_apply_sessions(id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
    VALUES($1,$2,$3,'https://jobs.lever.co/acme/1','jobs.lever.co','1',$4,'EXTRACTED',$4,$4)`, [sessionId, userId, tenantId, now]);
  const fetched: string[] = [];
  const service = new OutreachService(store, {
    sessionJob: async (user, _tenant, id) => user === userId && id === sessionId
      ? { title: 'Backend Engineer', company: 'Acme', description: "You'll report to Ada Obi, Head of Engineering. Questions: jobs@acme.com", url: 'https://jobs.lever.co/acme/1' } : null,
    profile: async () => buildScoringProfile({ basics: { label: 'Backend Engineer' }, skills: [{ name: 'TypeScript' }] } as never),
    fetchPageText: async (url) => { fetched.push(url); if (!options.page) throw new Error('offline'); return options.page; },
    generation: options.model ? { generator: { model: 'fake', generate: async (request: GenerationRequest) => ({ text: options.model!(request), model: 'fake', inputTokens: null, outputTokens: null }) },
      budget: new DailyCallBudget(100), timeoutMs: 1000 } : null,
    search: options.search ? { provider: 'fake', search: async () => options.search! } : null,
  });
  return { store, service, userId, tenantId, sessionId, fetched };
}

test('posting, page, search and manual contacts are stored with the application, without duplicates', async () => {
  const { store, service, userId, tenantId, sessionId, fetched } = await setup({
    page: { finalUrl: 'https://acme.com/team', text: 'Our team: Head of People Bola Ade. Co-founder Chidi Okafor.' },
    search: [
      { title: 'Ada Obi - Head of Engineering - Acme | LinkedIn', url: 'https://www.linkedin.com/in/ada', snippet: 'Head of Engineering at Acme. ada.obi@gmail.com +234 801 000 0000' },
      { title: 'Femi Bello - VP Engineering - Globex', url: 'https://globex.com/team', snippet: 'Femi leads engineering at Globex.' },
      { title: 'Acme hires Kemi Ade as Director of Engineering', url: 'https://news.example/acme', snippet: 'Acme named Director of Engineering Kemi Ade this week.' },
    ],
  });
  const fromPosting = await service.fromPosting(userId, tenantId, sessionId);
  assert.deepEqual(fromPosting.map((contact) => [contact.name ?? contact.email, contact.source]), [['Ada Obi', 'POSTING'], ['jobs@acme.com', 'POSTING']]);

  const fromPage = await service.fromPage(userId, tenantId, sessionId, { url: 'https://acme.com/team' });
  assert.deepEqual(fromPage.map((contact) => contact.name).sort(), ['Bola Ade', 'Chidi Okafor']);
  assert.deepEqual(fetched, ['https://acme.com/team']);

  const fromSearch = await service.fromSearch(userId, tenantId, sessionId);
  assert.deepEqual(fromSearch.map((contact) => contact.name), ['Kemi Ade'], 'Ada is already known; the Globex person is a different company');
  const all = await service.contacts(userId, tenantId, sessionId);
  assert.ok(all.every((contact) => contact.source !== 'SEARCH' || contact.email === null), 'no emails from search');
  assert.ok(!JSON.stringify(all).includes('gmail.com') && !JSON.stringify(all).includes('+234'), 'personal details in a snippet are never kept');

  const manual = await service.addManual(userId, tenantId, sessionId, { name: 'Zara Musa', title: 'Recruiter', email: 'Zara@Acme.com' });
  assert.equal(manual[0].email, 'zara@acme.com');
  await assert.rejects(service.addManual(userId, tenantId, sessionId, { email: 'not-an-email' }), /does not look right/);
  await assert.rejects(service.fromPosting('someone-else', tenantId, sessionId), (error: OutreachError) => error.code === 'NOT_FOUND');

  // Deleting the application deletes its contacts.
  await store.execute('DELETE FROM instant_apply_sessions WHERE id = $1', [sessionId]);
  assert.equal((await store.query('SELECT id FROM outreach_contacts')).length, 0);
  store.close();
});

test('LinkedIn, social media and job boards are never fetched as pages', async () => {
  const { store, service, userId, tenantId, sessionId, fetched } = await setup({ page: { finalUrl: 'https://www.linkedin.com/company/acme', text: 'x' } });
  for (const url of ['https://www.linkedin.com/in/ada', 'https://x.com/acme', 'https://uk.indeed.com/cmp/acme']) {
    await assert.rejects(service.fromPage(userId, tenantId, sessionId, { url }), (error: OutreachError) => error.code === 'BLOCKED', url);
  }
  assert.deepEqual(fetched, []);
  await assert.rejects(service.fromPage(userId, tenantId, sessionId, { url: 'https://acme.com/redirects-to-linkedin' }), (error: OutreachError) => error.code === 'BLOCKED');
  await assert.rejects(service.fromPage(userId, tenantId, sessionId, { url: 'http://acme.com/team' }), /https/);
  // Pasted text works for anything the user copied themselves.
  const pasted = await service.fromPage(userId, tenantId, sessionId, { text: 'Ada Obi · Head of Engineering at Acme. Hiring manager: Ada Obi.' });
  assert.equal(pasted[0].name, 'Ada Obi');
  assert.equal(pasted[0].sourceUrl, null);
  await assert.rejects(new OutreachService(store, { sessionJob: async () => null, profile: async () => buildScoringProfile(null), fetchPageText: async () => ({ finalUrl: '', text: '' }), generation: null, search: null })
    .fromSearch(userId, tenantId, sessionId), (error: OutreachError) => error.code === 'UNAVAILABLE');
  store.close();
});

test('drafting: model when available (verified), template otherwise; edits are kept', async () => {
  let addressed = '';
  const model = (request: GenerationRequest) => {
    if (request.purpose === 'CONTACT_FIND') return JSON.stringify({ contacts: [{ name: 'Made Up', title: 'CEO' }] });
    addressed = request.systemInstruction;
    return JSON.stringify({ message: 'Hi Ada,\n\nI have just applied for the Backend Engineer role at Acme. I work in TypeScript every day and enjoy building reliable backend services for teams like yours. Would you be open to a short chat about the role? Thank you for your time.\n\nBest regards' });
  };
  const { store, service, userId, tenantId, sessionId } = await setup({ model });
  const [ada] = await service.fromPosting(userId, tenantId, sessionId);
  assert.ok(!(await service.contacts(userId, tenantId, sessionId)).some((contact) => contact.name === 'Made Up'), 'invented people are dropped');
  const draft = await service.writeDraft(userId, tenantId, sessionId, ada.id);
  assert.equal(draft.method, 'AI');
  assert.match(addressed, /"Ada"/);
  const edited = await service.saveDraft(userId, tenantId, sessionId, 'Hi Ada, my own words.');
  assert.deepEqual([edited.method, edited.contactId], ['EDITED', ada.id]);
  await assert.rejects(service.saveDraft(userId, tenantId, sessionId, ''), /1 to 3,000/);
  await assert.rejects(service.writeDraft(userId, tenantId, sessionId, randomUUID()), /Contact not found/);
  store.close();

  const plain = await setup();
  const template = await plain.service.writeDraft(plain.userId, plain.tenantId, plain.sessionId, null);
  assert.deepEqual([template.method, template.body.startsWith('Hi [name],')], ['TEMPLATE', true]);
  plain.store.close();
});
