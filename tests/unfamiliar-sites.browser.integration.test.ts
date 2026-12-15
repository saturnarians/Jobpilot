import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { openStagehandSession } from '../packages/browser-prefill/src/stagehand-session.ts';
import { PREFILL_CONSENT_SCOPE, runPrefillRehearsal, type BrowserSession, type PrefillAdapterId, type RehearsalInput } from '../packages/browser-prefill/src/prefill-rehearsal.ts';

// Forms built the way unfamiliar career sites build them, in real Chrome. Skipped without Chrome.
const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const browser = { skip: chrome ? false : 'Chrome is not installed', timeout: 150_000 };
const page = (body: string) => `<!doctype html><html><body>${body}</body></html>`;

// A React-select style typeahead: typing filters a list; choosing an option shows it beside an emptied input.
const typeahead = (choices: string[]) => page(`<form method="post" action="/done">
  <div class="field"><div class="caption">Location</div>
    <div class="location-select"><span class="single-value" id="shown"></span>
      <input id="loc" role="combobox" aria-autocomplete="list" aria-controls="loc-list" aria-expanded="false" autocomplete="off"></div>
    <ul id="loc-list" role="listbox"></ul></div>
  <button type="submit">Submit application</button></form>
  <script>
    const choices = ${JSON.stringify(choices)};
    const input = document.getElementById('loc'), list = document.getElementById('loc-list');
    input.addEventListener('input', () => {
      const typed = input.value.toLowerCase();
      list.innerHTML = '';
      for (const choice of choices.filter((c) => typed && c.toLowerCase().includes(typed))) {
        const li = document.createElement('li'); li.setAttribute('role', 'option'); li.textContent = choice;
        li.onclick = () => { document.getElementById('shown').textContent = choice; input.value = ''; list.innerHTML = ''; };
        list.appendChild(li);
      }
    });
    // Like React selects: typed text that was never chosen is thrown away when the field loses focus.
    input.addEventListener('blur', () => setTimeout(() => { input.value = ''; }, 0));
  </script>`);

const ROUTES: Record<string, string> = {
  // No <label> anywhere: captions are divs and spans next to the inputs.
  '/div-captions': page(`<form method="post" action="/done">
    <div class="row"><div class="caption">Full name *</div><div class="control"><input name="f_1" required></div></div>
    <div class="row"><span>Email address</span><input name="f_2" type="text" required></div>
    <div class="row"><div class="caption">Phone</div><div class="control"><input name="f_3"></div></div>
    <div><p>Will you now or in the future require visa sponsorship?</p>
      <label><input type="radio" name="q_9" value="y"> Yes</label><label><input type="radio" name="q_9" value="n"> No</label></div>
    <button type="submit">Submit application</button></form>`),
  '/typeahead-one': typeahead(['Lagos, Lagos State, Nigeria', 'Lahore, Pakistan', 'London, United Kingdom']),
  '/typeahead-two': typeahead(['Lagos, Nigeria', 'Lagos, Portugal']),
  // A company careers page embedding a Greenhouse form, with its own search box that must not be filled.
  '/careers': page(`<h1>Careers at Acme</h1><input type="search" placeholder="Search jobs">
    <iframe id="grnhse_iframe" src="https://boards.greenhouse.io/embed/job_app?for=acme&token=4012345" width="600" height="400"></iframe>`),
  // Ashby's documented embed before its script has drawn the frame: the job in ?ashby_jid, the board in the settings.
  '/careers-ashby': page(`<h1>Careers</h1><div id="ashby_embed"></div>
    <script>window.__ashbyBaseJobBoardUrl = "https://jobs.ashbyhq.com/acme";</script>`),
  // Ashby with its frame drawn (the frame's address is the job page plus ?embed=js).
  '/careers-ashby-frame': page(`<h1>Careers</h1><iframe id="ashby_embed_iframe" src="https://jobs.ashbyhq.com/acme/0c7a1b52-3f1e-4d9a-9a7e-2b4c6d8e0f11?embed=js"></iframe>`),
  // Greenhouse's job-board embed before its script has run: ?gh_jid=<id> in the page, the board in the script address.
  // type="text/plain" keeps the address on the page without downloading Greenhouse's real script, which would draw its
  // frame at a speed that depends on the network.
  '/careers-gh': page(`<h1>Careers</h1><div id="grnhse_app"></div>
    <script type="text/plain" src="https://boards.greenhouse.io/embed/job_board/js?for=acme"></script>`),
  // The same page after the script ran: its frame uses the job-boards host, the job id in ?token.
  '/careers-gh-drawn': page(`<h1>Careers</h1><div id="grnhse_app"><iframe id="grnhse_iframe"
    src="https://job-boards.greenhouse.io/embed/job_app?for=acme&validityToken=x&token=4012345"></iframe></div>
    <script type="text/plain" src="https://boards.greenhouse.io/embed/job_board/js?for=acme"></script>`),
  '/acme/0c7a1b52-3f1e-4d9a-9a7e-2b4c6d8e0f11/application': page(`<form method="post" action="/done"><label>Name <input name="_systemfield_name" required></label>
    <label>Email <input type="email" name="_systemfield_email" required></label><button type="submit">Submit Application</button></form>`),
  // Stands in for the Greenhouse board's own page (the harness serves https://boards.greenhouse.io/... from here).
  '/acme/jobs/4012345': page(`<form method="post" action="/done"><label>First Name <input name="first_name" required></label>
    <label>Email <input type="email" name="email" required></label><button type="submit">Submit application</button></form>`),
};

async function serve(): Promise<{ server: Server; base: string; posts: () => string[] }> {
  const posts: string[] = [];
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.method === 'POST') { posts.push(request.url ?? ''); return response.end(page('<h1>Thank you for applying</h1>')); }
    response.end(ROUTES[new URL(request.url ?? '/', 'http://x').pathname] ?? page('<p>Not found</p>'));
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  return { server, base: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`, posts: () => [...posts] };
}

async function run(start: string, adapters: PrefillAdapterId[] = ['generic-rehearsal']) {
  const fixture = await serve();
  const stamp = new Date().toISOString();
  const opened: string[] = [];
  const input: RehearsalInput = {
    userId: 'u1', sessionId: 's1', jobUrl: `https://careers.acme.ng${start}`, mode: 'REHEARSAL',
    enabledAdapters: new Set(adapters),
    consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: stamp },
    facts: [{ key: 'full name', value: 'Ada Lovelace', verified: true }, { key: 'first name', value: 'Ada', verified: true },
      { key: 'email', value: 'ada@example.com', verified: true }, { key: 'phone', value: '+234 800 000 0000', verified: true },
      { key: 'location', value: 'Lagos', verified: true }],
    isPublicUrl: async () => true,
  };
  try {
    const result = await runPrefillRehearsal(input, async (): Promise<BrowserSession> => {
      const real = await openStagehandSession({ executablePath: chrome, headless: true, disableSandbox: Boolean(process.env.CI), formWaitMs: 1_500 });
      return { ...real,
        open: async (url) => { opened.push(url); const target = new URL(url); await real.open(`${fixture.base}${target.pathname}${target.search}`); return { finalUrl: url }; },
        currentUrl: async () => `https://careers.acme.ng${new URL(await real.currentUrl!()).pathname}` };
    });
    return { result, posts: fixture.posts(), opened };
  } finally { fixture.server.close(); }
}

test('fields captioned by divs and spans (no <label>) are recognised and filled; a radio shows its question', browser, async () => {
  const { result, posts } = await run('/div-captions');
  const byLabel = (start: string) => result.fields.find((field) => field.label.startsWith(start));
  for (const start of ['Full name', 'Email address', 'Phone']) assert.equal(byLabel(start)?.verified, true, `${start}: ${JSON.stringify(result.fields)}`);
  const radios = result.fields.filter((field) => field.kind === 'radio');
  assert.equal(radios.length, 1, 'one question, not one field per button');
  assert.match(radios[0].label, /^Will you now or in the future require visa sponsorship\?/);
  assert.deepEqual(radios[0].options, ['Yes', 'No']);
  assert.ok(radios.every((radio) => !radio.filled), 'choices are the candidate\'s to make');
  assert.deepEqual(posts, []);
});

test('a typeahead gets the single option that matches; the shown option is what is verified', browser, async () => {
  const { result } = await run('/typeahead-one');
  const location = result.fields.find((field) => field.label.startsWith('Location'));
  assert.equal(location?.verified, true, JSON.stringify(result.fields));
});

test('a typeahead with two matching options is left for the user, not guessed', browser, async () => {
  const { result } = await run('/typeahead-two');
  const location = result.fields.find((field) => field.label.startsWith('Location'));
  assert.equal(location?.verified, false);
  assert.equal(location?.status, 'NEEDS_USER_INPUT');
});

test('a careers page embedding a Greenhouse form is filled as Greenhouse, on the board\'s own page; its search box is ignored', browser, async () => {
  const { result, opened, posts } = await run('/careers', ['generic-rehearsal', 'greenhouse-rehearsal']);
  assert.equal(result.adapterId, 'greenhouse-rehearsal', result.reason);
  assert.equal(result.formUrl, 'https://boards.greenhouse.io/acme/jobs/4012345');
  assert.deepEqual(opened, ['https://careers.acme.ng/careers', 'https://boards.greenhouse.io/acme/jobs/4012345']);
  assert.deepEqual(result.fields.map((field) => [field.label.split(' ')[0], field.verified]), [['First', true], ['Email', true]]);
  assert.deepEqual(posts, []);
});

test('an embedded portal that is switched off is not followed', browser, async () => {
  const { result, opened } = await run('/careers', ['generic-rehearsal']);
  assert.equal(opened.length, 1);
  assert.equal(result.adapterId, 'generic-rehearsal');
});

test('a careers page with Ashby\'s embed is filled on Ashby\'s own form, even before the frame is drawn', browser, async () => {
  for (const start of ['/careers-ashby?ashby_jid=0c7a1b52-3f1e-4d9a-9a7e-2b4c6d8e0f11', '/careers-ashby-frame']) {
    const { result, opened, posts } = await run(start, ['generic-rehearsal', 'ashby-rehearsal']);
    assert.equal(result.adapterId, 'ashby-rehearsal', `${start}: ${result.reason}`);
    assert.equal(opened[1], 'https://jobs.ashbyhq.com/acme/0c7a1b52-3f1e-4d9a-9a7e-2b4c6d8e0f11/application');
    assert.deepEqual(result.fields.map((field) => [field.label.split(' ')[0], field.verified]), [['Name', true], ['Email', true]]);
    assert.deepEqual(posts, []);
  }
});

test('a careers page with Greenhouse\'s job-board embed and ?gh_jid is filled on the board\'s page', browser, async () => {
  const { result, opened } = await run('/careers-gh?gh_jid=4012345', ['generic-rehearsal', 'greenhouse-rehearsal']);
  assert.equal(result.adapterId, 'greenhouse-rehearsal', result.reason);
  assert.equal(opened[1], 'https://boards.greenhouse.io/acme/jobs/4012345');
});

test('once Greenhouse\'s script has drawn its frame, the frame is followed (the job is not counted twice)', browser, async () => {
  const { result, opened } = await run('/careers-gh-drawn?gh_jid=4012345', ['generic-rehearsal', 'greenhouse-rehearsal']);
  assert.equal(result.adapterId, 'greenhouse-rehearsal', result.reason);
  assert.equal(opened[1], 'https://job-boards.greenhouse.io/acme/jobs/4012345');
});

test('a job id the page makes up is re-checked and not followed', browser, async () => {
  const { result, opened } = await run('/careers-ashby?ashby_jid=..%2F..%2Fadmin', ['generic-rehearsal', 'ashby-rehearsal']);
  assert.equal(opened.length, 1);
  assert.equal(result.adapterId, 'generic-rehearsal');
});
