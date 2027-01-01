import test from 'node:test';
import assert from 'node:assert/strict';
import { signUp, startApi } from './support/start-api.ts';
import { testDb } from './support/test-db.ts';

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

test('opportunities: read an official page, save, share, filter, save for later, closing soon, privacy and deletion', { timeout: 120_000 }, async (t) => {
  const api = await startApi({ JOBPILOT_TEST_OPPORTUNITY_FIXTURE: '1' });
  t.after(() => api.stop());
  const ada = await signUp(api.base, 'opp-ada@example.com');
  const bola = await signUp(api.base, 'opp-bola@example.com');
  const admin = await signUp(api.base, 'opp-admin@example.com');
  const db = await testDb(api);
  t.after(() => db.close());
  await db.run("UPDATE users SET role = 'ADMIN' WHERE email = ?", 'opp-admin@example.com');
  const call = async (cookie: string, path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(`${api.base}${path}`, { method, headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };

  // Reading a page saves nothing and fills what the page states.
  const read = await call(ada, '/api/v1/opportunities/read', 'POST', { url: 'https://scholarship.example.org/masters' });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const draft = read.body.data;
  assert.equal(draft.title, 'Example Global Masters Scholarship');
  assert.equal(draft.provider, 'Example Foundation');
  assert.equal(draft.deadline, `${new Date().getUTCFullYear() + 1}-03-15`);
  assert.equal(draft.applicationFee, 'NONE');
  assert.equal(draft.aiPolicy, 'BANNED');
  assert.equal(draft.level, 'MASTERS');
  assert.deepEqual(draft.requirements, ['Personal statement or essay', 'Reference letters', 'Academic transcripts']);
  assert.equal((await call(ada, '/api/v1/opportunities')).body.data.length, 0, 'reading saves nothing');
  assert.equal((await call(ada, '/api/v1/opportunities/read', 'POST', { url: 'http://scholarship.example.org/' })).status, 400);

  // A user's listing is private; only an admin can share one.
  assert.equal((await call(ada, '/api/v1/opportunities', 'POST', { ...draft, share: true })).status, 403);
  const mine = await call(ada, '/api/v1/opportunities', 'POST', draft);
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  assert.equal(mine.body.data.shared, false);
  assert.equal((await call(ada, '/api/v1/opportunities', 'POST', draft)).status, 409, 'the same page once per person');
  assert.equal((await call(bola, '/api/v1/opportunities')).body.data.length, 0, 'not visible to anyone else');
  assert.equal((await call(bola, `/api/v1/opportunities/${mine.body.data.id}`)).status, 404);
  assert.equal((await call(bola, `/api/v1/opportunities/${mine.body.data.id}`, 'DELETE')).status, 404);

  // Deadlines: a passed one is refused, an unknown one must be given, rolling is explicit.
  const base = { officialUrl: 'https://funder.example.org/fellowship', title: 'Leaders Fellowship', provider: 'Funder', kind: 'FELLOWSHIP', level: 'PROFESSIONAL' };
  assert.equal((await call(admin, '/api/v1/opportunities', 'POST', { ...base, deadline: day(-1), share: true })).status, 400);
  assert.equal((await call(admin, '/api/v1/opportunities', 'POST', { ...base, share: true })).status, 400);
  const shared = await call(admin, '/api/v1/opportunities', 'POST', { ...base, deadline: day(5), applicationFee: 'FEE', share: true });
  assert.equal(shared.status, 201, JSON.stringify(shared.body));
  const grant = await call(admin, '/api/v1/opportunities', 'POST', { officialUrl: 'https://funder.example.org/grant', title: 'Travel Grant', provider: 'Funder', kind: 'GRANT', rolling: true, applicationFee: 'NONE', share: true });
  assert.equal(grant.status, 201);

  // Everyone sees shared listings, soonest first, rolling last; filters narrow them.
  const listed = (await call(bola, '/api/v1/opportunities')).body;
  assert.deepEqual(listed.data.map((item: any) => item.title), ['Leaders Fellowship', 'Travel Grant']);
  assert.equal(listed.data[0].daysLeft, 5);
  assert.equal(listed.canShare, false);
  assert.equal((await call(admin, '/api/v1/opportunities')).body.canShare, true);
  assert.deepEqual((await call(bola, '/api/v1/opportunities?noFee=1')).body.data.map((item: any) => item.title), ['Travel Grant']);
  assert.deepEqual((await call(bola, '/api/v1/opportunities?kinds=FELLOWSHIP')).body.data.map((item: any) => item.title), ['Leaders Fellowship']);
  assert.deepEqual((await call(bola, '/api/v1/opportunities?within=7')).body.data.map((item: any) => item.title), ['Leaders Fellowship']);
  assert.deepEqual((await call(bola, '/api/v1/opportunities?q=travel')).body.data.map((item: any) => item.title), ['Travel Grant']);
  assert.deepEqual((await call(ada, '/api/v1/opportunities')).body.data.map((item: any) => item.title),
    ['Leaders Fellowship', 'Example Global Masters Scholarship', 'Travel Grant'], 'shared plus their own');

  // A listing whose deadline passes disappears without any job running.
  await db.run("UPDATE opportunities SET deadline = ? WHERE title = 'Leaders Fellowship'", day(-1));
  assert.deepEqual((await call(bola, '/api/v1/opportunities')).body.data.map((item: any) => item.title), ['Travel Grant']);
  assert.equal((await call(bola, `/api/v1/opportunities/${shared.body.data.id}/save`, 'PUT')).status, 404, 'a closed listing cannot be saved');
  await db.run("UPDATE opportunities SET deadline = ? WHERE title = 'Leaders Fellowship'", day(5));

  // Saving, preferences and the Closing soon card.
  assert.equal((await call(bola, `/api/v1/opportunities/${shared.body.data.id}/save`, 'PUT')).status, 200);
  assert.deepEqual((await call(bola, '/api/v1/opportunities?saved=1')).body.data.map((item: any) => [item.title, item.saved]), [['Leaders Fellowship', true]]);
  let soon = (await call(bola, '/api/v1/opportunities/closing-soon')).body.data;
  assert.deepEqual(soon.items.map((item: any) => item.title), ['Leaders Fellowship'], 'rolling listings have no deadline to warn about');
  assert.equal(soon.warnDays, 14);
  assert.equal((await call(bola, '/api/v1/opportunities/preferences', 'PUT', { kinds: [], warnDays: 14 })).status, 400);
  assert.equal((await call(bola, '/api/v1/opportunities/preferences', 'PUT', { kinds: ['SCHOLARSHIP'], warnDays: 91 })).status, 400);
  assert.deepEqual((await call(bola, '/api/v1/opportunities/preferences', 'PUT', { kinds: ['SCHOLARSHIP'], noFeeOnly: true, warnDays: 3 })).body.data,
    { kinds: ['SCHOLARSHIP'], noFeeOnly: true, warnDays: 3 });
  soon = (await call(bola, '/api/v1/opportunities/closing-soon')).body.data;
  assert.deepEqual(soon.items, [], 'outside the 3-day window');
  assert.equal((await call(bola, `/api/v1/opportunities/${shared.body.data.id}/save`, 'DELETE')).status, 200);

  // Only an admin removes a shared listing.
  assert.equal((await call(bola, `/api/v1/opportunities/${grant.body.data.id}`, 'DELETE')).status, 404);
  assert.equal((await call(admin, `/api/v1/opportunities/${grant.body.data.id}`, 'DELETE')).status, 200);

  // Deleting an account removes its private listings and saves; shared listings stay.
  await call(ada, `/api/v1/opportunities/${shared.body.data.id}/save`, 'PUT');
  const deleted = await call(ada, '/api/v1/account/delete', 'POST', { password: 'correct horse battery staple', confirm: 'DELETE MY ACCOUNT' });
  assert.ok([200, 202].includes(deleted.status), JSON.stringify(deleted.body));
  assert.equal((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM opportunities WHERE title = 'Example Global Masters Scholarship'"))!.n, 0);
  assert.equal((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM opportunity_saves'))!.n, 0);
  assert.equal(Number((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM opportunities WHERE user_id IS NULL"))!.n), 1);
});

test('the page, and the navigation with Settings at the bottom', async (t) => {
  const api = await startApi();
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'opp-nav@example.com');
  const html = await (await fetch(`${api.base}/opportunities`, { headers: { cookie } })).text();
  assert.match(html, /<h1>Opportunities<\/h1>/);
  assert.match(html, /never drafts, rewrites or fills/);
  const menu = html.slice(html.indexOf('<nav id="menu"'), html.indexOf('</nav>', html.indexOf('<nav id="menu"')));
  const workspace = menu.slice(menu.indexOf('Your workspace'), menu.indexOf('More tools'));
  assert.deepEqual([...workspace.matchAll(/<\/svg>([^<]+)<\/a>/g)].map((match) => match[1]),
    ['Overview', 'Find jobs', 'Opportunities', 'Queue', 'Applications', 'Form fills', 'Resume']);
  const settings = menu.slice(menu.indexOf('<h2>Settings</h2>'));
  assert.deepEqual([...settings.matchAll(/<\/svg>([^<]+)<\/a>/g)].map((match) => match[1]), ['Account', 'Automation']);
  assert.match(settings, /id="log-out"/, 'Log out is in Settings');
  assert.ok(menu.indexOf('id="admin-link"') < menu.indexOf('<h2>Settings</h2>'), 'Admin sits above Settings');
  assert.equal((menu.match(/id="admin-link"/g) ?? []).length, 1);
  assert.equal((menu.match(/href="\/account"/g) ?? []).length, 1, 'Account only once');
  const tabs = html.slice(html.indexOf('<nav class="tabbar"'), html.indexOf('</nav>', html.indexOf('<nav class="tabbar"')));
  assert.deepEqual([...tabs.matchAll(/<\/svg>([^<]+)<\/a>/g)].map((match) => match[1]), ['Overview', 'Queue', 'Find jobs', 'Applications'], 'the phone bar is unchanged');
});
