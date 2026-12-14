import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { applicationFormUrl, hasForm, sameQuestion } from '../apps/extension/apply-flow.js';

const script = readFileSync(new URL('../apps/extension/fill-form.js', import.meta.url), 'utf8');
const { jobpilotIsOpenQuestion } = new Function(`${script}; return { jobpilotIsOpenQuestion };`)() as {
  jobpilotIsOpenQuestion: (text: string, tagName: string, type?: string) => boolean;
};

test('the side panel has one action button, and settings hold the rest', () => {
  for (const file of ['sidepanel.html', 'popup.html']) {
    const html = readFileSync(new URL(`../apps/extension/${file}`, import.meta.url), 'utf8');
    const outside = html.replace(/<details[\s\S]*?<\/details>/, '');
    assert.deepEqual([...outside.matchAll(/<button[^>]*id="([^"]+)"/g)].map((match) => match[1]), ['apply', 'continue', 'stop', 'submit'], `${file}: Apply, Fill and continue, Stop, and the review's Submit`);
    assert.match(html, /never submits by itself/i);
    assert.match(html, /<div id="review"[^>]*hidden/, 'the Submit button is hidden until a review is shown');
    assert.doesNotMatch(html, /id="(capture|send|fill|connect|consent)"/, 'the old multi-step buttons are gone');
  }
  const client = readFileSync(new URL('../apps/extension/popup.js', import.meta.url), 'utf8');
  assert.match(client, /'instant_apply:quick_fill'/);
  assert.doesNotMatch(client, /\.submit\(|requestSubmit|\.click\(\)/, 'the panel itself never submits or clicks the employer page');
  // The only press of Submit: jobpilotPress('submit', …), inside submitReviewed, which runs from the review's button.
  assert.equal(client.match(/jobpilotPress\('submit'/g)?.length, 1);
  assert.match(client, /submitButton\.addEventListener\('click'[\s\S]*?submitReviewed\(\)/);
  const page = readFileSync(new URL('../apps/extension/fill-form.js', import.meta.url), 'utf8');
  const clicks = [...page.matchAll(/function (\w+)[^]*?(?=\nfunction |\nasync function |$)/g)].filter((match) => /\.click\(\)/.test(match[0])).map((match) => match[1]);
  assert.deepEqual(clicks.sort(), ['jobpilotChoose', 'jobpilotPress'], 'page clicks: choosing your answers, and jobpilotPress');
  assert.match(client, /chrome\.permissions\.request\(\{ origins: neededOrigins\(origin\) \}\)/, 'one prompt for server and job sites, inside the click');
});

test('Lever and Ashby postings open their own application page; others stay put', () => {
  assert.equal(applicationFormUrl('https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b'), 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/apply');
  assert.equal(applicationFormUrl('https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/apply'), null, 'already on the form');
  assert.equal(applicationFormUrl('https://jobs.ashbyhq.com/acme/1234-abcd'), 'https://jobs.ashbyhq.com/acme/1234-abcd/application');
  assert.equal(applicationFormUrl('https://boards.greenhouse.io/acme/jobs/123'), null, 'Greenhouse shows the form on the posting');
  assert.equal(applicationFormUrl('https://evil.example/acme/1'), null);
  assert.equal(applicationFormUrl('http://jobs.lever.co/acme/1'), null);
});

test('a page has a form when some frame shows two or more empty fields', () => {
  assert.equal(hasForm([{ emptyFields: 1 }]), false, 'a lone search box is not a form');
  assert.equal(hasForm([{ emptyFields: 0 }, { emptyFields: 5 }]), true, 'a form in an embedded ATS frame counts');
  assert.equal(hasForm([]), false);
  assert.equal(sameQuestion('Why  Acme?\n', 'why acme?'), true);
});

test('open questions in the page script match the server rule', () => {
  assert.equal(jobpilotIsOpenQuestion('Why do you want to work here?', 'INPUT', 'text'), true);
  assert.equal(jobpilotIsOpenQuestion('Tell us about a project you led', 'INPUT', 'text'), true);
  assert.equal(jobpilotIsOpenQuestion('Additional information for us', 'TEXTAREA'), true);
  assert.equal(jobpilotIsOpenQuestion('Website', 'INPUT', 'text'), false);
  assert.equal(jobpilotIsOpenQuestion('What are your salary expectations?', 'TEXTAREA'), false);
  assert.equal(jobpilotIsOpenQuestion('Do you need visa sponsorship to work here?', 'INPUT', 'text'), false);
  assert.equal(jobpilotIsOpenQuestion('Why do you want to work here?', 'INPUT', 'email'), false);
});

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const FORM = `<!doctype html><html><body><script>window.submitted = 0;</script>
<form onsubmit="window.submitted++; return false">
<label for="n">Full name*</label><input id="n" required>
<label for="w">Why do you want to work at Acme?*</label><textarea id="w" required></textarea>
<label for="s">What are your salary expectations?</label><textarea id="s"></textarea>
<label for="p">Portfolio</label><input id="p">
<label for="typed">Describe a system you designed</label><textarea id="typed"></textarea>
<button type="submit">Submit application</button></form></body></html>`;

test('in Chrome: fill leaves open questions, drafts go only into those fields and are outlined, nothing is submitted',
  { skip: chrome ? false : 'Chrome is not installed', timeout: 90_000 }, async () => {
    const server = createServer((_request, response) => { response.setHeader('content-type', 'text/html'); response.end(FORM); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const { localBrowser, Stagehand } = await import('@browserbasehq/stagehand');
    const browser = await localBrowser.launch({ headless: true, executablePath: chrome, ...(process.env.CI ? { chromiumSandbox: false } : {}) } as never);
    const stagehand = await Stagehand.create({ browser } as never);
    try {
      const [page] = await browser.context.pages();
      await page.goto(`${base}/form`);
      const probe = await page.evaluate(`${script}\n;jobpilotProbe()`) as { emptyFields: number; guard: string | null };
      assert.equal(probe.emptyFields, 5);
      assert.equal(probe.guard, null);
      const result = await page.evaluate(`${script}\n;jobpilotFill(${JSON.stringify([{ key: 'full name', value: 'Ada Obi' }])})`) as {
        filled: Array<{ key: string }>; left: Array<{ i: number; label: string; open: boolean; required: boolean }> };
      assert.deepEqual(result.filled.map((item) => item.key), ['full name']);
      const open = result.left.filter((item) => item.open);
      assert.deepEqual(open.map((item) => item.label), ['Why do you want to work at Acme?', 'Describe a system you designed'], 'salary and portfolio are not open questions');
      assert.equal(result.left.find((item) => item.label.startsWith('Why'))?.required, true);

      // The user types into one question before the drafts arrive: their text wins.
      await page.evaluate(`document.getElementById('typed').value = 'My own words'`);
      const drafts = open.map((item) => ({ i: item.i, value: `Draft for ${item.label}` }));
      const done = await page.evaluate(`jobpilotFillDrafts(${JSON.stringify(drafts)})`);
      assert.equal(done, 1);
      const state = await page.evaluate(`({ why: document.getElementById('w').value, typed: document.getElementById('typed').value,
        outline: document.getElementById('w').style.outlineStyle, submitted: window.submitted, salary: document.getElementById('s').value })`) as Record<string, unknown>;
      assert.equal(state.why, 'Draft for Why do you want to work at Acme?');
      assert.equal(state.typed, 'My own words');
      assert.equal(state.outline, 'dashed', 'drafts are marked on the form');
      assert.equal(state.salary, '');
      assert.equal(state.submitted, 0);
    } finally {
      await stagehand.close().catch(() => undefined);
      await browser.close();
      server.close();
    }
  });
