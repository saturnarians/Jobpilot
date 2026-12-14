import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { decideStep } from '../apps/extension/apply-flow.js';

// The extension's page script, in real Chrome, on a local four-page form. The panel's loop (popup.js continueFlow) is
// mirrored here step for step with the same page functions and the same decideStep; only chrome.* calls are replaced.
const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const browser = { skip: chrome ? false : 'Chrome is not installed', timeout: 120_000 };
const script = readFileSync(new URL('../apps/extension/fill-form.js', import.meta.url), 'utf8');

const page = (body: string) => `<!doctype html><html><body>${body}</body></html>`;
const go = (to: string) => `onclick="location.href='${to}'"`;
const PAGES: Record<string, string> = {
  '/apply/1': page(`<h1>Your details</h1><form onsubmit="return false">
    <label for="n">Full name*</label><input id="n" required>
    <label for="e">Email*</label><input id="e" type="email" required>
    <button type="button">Back</button><button type="button">Save for later</button>
    <button type="button" ${go('/apply/2')}>Next</button></form>`),
  '/apply/2': page(`<h2>Voluntary Disclosures</h2><form onsubmit="return false">
    <label for="g">Gender</label><select id="g" aria-required="true"><option>Select One</option><option>Male</option><option>Female</option><option>I decline to self-identify</option></select>
    <button type="button" ${go('/apply/3')}>Save and Continue</button></form>`),
  '/apply/3': page(`<h1>Questions</h1><form onsubmit="return false">
    <label for="q">Notice period*</label><input id="q" required>
    <button type="button" ${go('/apply/4')}>Save and Continue</button></form>`),
  '/apply/4': page(`<h1>Review your application</h1><form method="post" action="/done">
    <button type="button" ${go('/apply/3')}>Back</button><button type="submit">Submit application</button></form>`),
  // Trick buttons: none of them may ever be pressed as Next.
  '/buttons/pay': page(`<form onsubmit="return false"><button type="button">Pay now</button><button type="button">Sign in</button><button type="button">Apply with LinkedIn</button></form>`),
  '/buttons/two-ways': page(`<form onsubmit="return false"><button type="button">Next</button><button type="button">Continue</button></form>`),
  '/buttons/next-and-submit': page(`<form method="post" action="/done"><button type="button">Next</button><button type="submit">Submit</button></form>`),
  '/buttons/icon-submit': page(`<form method="post" action="/done"><button type="button">Next</button><button type="submit" aria-label=""><svg width="10" height="10"></svg></button></form>`),
};

async function withChrome(run: (page: { goto(url: string): Promise<unknown>; evaluate(expression: string): Promise<unknown> }, base: string, posts: () => number) => Promise<void>) {
  let posted = 0;
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.method === 'POST') { posted++; return response.end(page('<h1>Thank you for applying!</h1>')); }
    response.end(PAGES[new URL(request.url ?? '/', 'http://x').pathname] ?? page('<p>Not found</p>'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const { localBrowser, Stagehand } = await import('@browserbasehq/stagehand');
  const instance = await localBrowser.launch({ headless: true, executablePath: chrome, ...(process.env.CI ? { chromiumSandbox: false } : {}) } as never);
  const stagehand = await Stagehand.create({ browser: instance } as never);
  try {
    const [tab] = await instance.context.pages();
    await run(tab as never, base, () => posted);
  } finally {
    await stagehand.close().catch(() => undefined);
    await instance.close();
    server.close();
  }
}

type Steps = { url: string; next: string[]; submit: string[]; unknownSubmit: number; guard: string | null; requiredLeft: string[]; signature: string; text: string };
const call = async <T>(tab: { evaluate(expression: string): Promise<unknown> }, expression: string): Promise<T> => {
  // The panel injects fill-form.js before each call; so does this.
  for (let attempt = 0; ; attempt++) {
    try { return await tab.evaluate(`${script}\n;${expression}`) as T; }
    catch (error) { if (attempt > 20) throw error; await new Promise((resolve) => setTimeout(resolve, 150)); } // mid-navigation
  }
};

/** popup.js continueFlow, with the panel's chrome.* calls replaced by evaluate. Returns where it stopped. */
async function fillAndContinue(tab: { evaluate(expression: string): Promise<unknown> }, fields: Array<{ key: string; value: string }>, options = { eeo: false }) {
  const opts = JSON.stringify(options);
  const pressed: string[] = [];
  for (let moved = 0; ; ) {
    await call(tab, `jobpilotFill(${JSON.stringify(fields)}, ${opts})`);
    await call(tab, `jobpilotChoose(${JSON.stringify(fields)}, ${opts})`);
    const steps = await call<Steps>(tab, `jobpilotSteps(${JSON.stringify(fields)}, ${opts})`);
    const decision = decideStep([{ ...steps, frameId: 0 }], moved, 0);
    if (decision.action !== 'next') return { decision, pressed, steps };
    assert.equal(await call(tab, `jobpilotPress('next', ${JSON.stringify(decision.label)})`), true);
    pressed.push(decision.label);
    moved++;
    let changed = false;
    for (let waited = 0; waited < 10_000 && !changed; waited += 200) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      changed = (await call<string>(tab, 'jobpilotSignature()')) !== steps.signature;
    }
    assert.ok(changed, 'the page moved on');
  }
}

const FACTS = [{ key: 'full name', value: 'Ada Obi' }, { key: 'email', value: 'ada@example.com' }];

test('with the sensitive-answers setting off, Fill and continue stops on the equal-opportunity page and leaves it alone, even with a gender detail', browser, async () => {
  await withChrome(async (tab, base, posts) => {
    await tab.goto(`${base}/apply/1`);
    // A profile detail named "gender" is there, but the sensitive-answers setting is off: the page stays yours.
    const run = await fillAndContinue(tab, [...FACTS, { key: 'gender', value: 'Female' }], { eeo: false });
    assert.deepEqual(run.pressed, ['Next']);
    assert.deepEqual(run.decision, { action: 'stop', reason: 'EQUAL_OPPORTUNITY' });
    assert.equal(await call(tab, `document.getElementById('g').value`), 'Select One');
    assert.equal(posts(), 0);
  });
});

test('with your saved answers it fills the equal-opportunity page, stops for a required answer, reaches Submit, and sends only on your tap', browser, async () => {
  await withChrome(async (tab, base, posts) => {
    await tab.goto(`${base}/apply/1`);
    const fields = [...FACTS, { key: 'gender', value: 'Female' }];
    const first = await fillAndContinue(tab, fields, { eeo: true });
    assert.deepEqual(first.pressed, ['Next', 'Save and Continue']);
    assert.equal(first.decision.action, 'stop');
    assert.deepEqual(first.decision, { action: 'stop', reason: 'REQUIRED', left: ['Notice period'] });

    // You answer, then click Fill and continue again.
    await call(tab, `jobpilotSetValue(document.getElementById('q'), '1 month')`);
    const second = await fillAndContinue(tab, fields, { eeo: true });
    assert.deepEqual(second.pressed, ['Save and Continue']);
    assert.equal(second.decision.action, 'review');
    assert.equal((second.decision as { label: string }).label, 'Submit application');
    assert.equal(posts(), 0, 'reaching the last page sends nothing');

    // Your tap: the page is checked again, then Submit is pressed once.
    const again = decideStep([{ ...await call<Steps>(tab, `jobpilotSteps(${JSON.stringify(fields)}, {"eeo":true})`), frameId: 0 }], 0, 0);
    assert.deepEqual(again, second.decision);
    const before = second.steps.text;
    assert.equal(await call(tab, `jobpilotPress('submit', 'Submit application')`), true);
    let confirmed = false;
    for (let waited = 0; waited < 10_000 && !confirmed; waited += 200) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      confirmed = await call<boolean>(tab, `jobpilotConfirmation(${JSON.stringify(before)})`);
    }
    assert.ok(confirmed);
    assert.equal(posts(), 1);
  });
});

test('trick buttons are never pressed as Next; unclear pages stop', browser, async () => {
  await withChrome(async (tab, base, posts) => {
    const decide = async (path: string) => {
      await tab.goto(`${base}${path}`);
      return decideStep([{ ...await call<Steps>(tab, 'jobpilotSteps([])'), frameId: 0 }], 0, 0);
    };
    assert.deepEqual(await decide('/buttons/pay'), { action: 'stop', reason: 'NO_BUTTON' });
    assert.deepEqual(await decide('/buttons/two-ways'), { action: 'stop', reason: 'NEXT_UNCLEAR' });
    assert.equal((await decide('/buttons/next-and-submit')).action, 'review', 'a page with Submit is the last page, even beside a Next');
    assert.equal(await call(tab, `jobpilotPress('next', 'Next')`), false, 'Next is never pressed on a page that shows Submit');
    assert.deepEqual(await decide('/buttons/icon-submit'), { action: 'stop', reason: 'SUBMIT_UNCLEAR' });
    assert.equal(await call(tab, `jobpilotPress('submit', 'Submit')`), false, 'a label that is not on the page is never pressed');
    assert.equal(posts(), 0);
  });
});

test('decideStep: stops come before any press; drafts and page limits stop the run', () => {
  const frame = (over: Record<string, unknown>) => ({ frameId: 0, url: 'https://x/', guard: null, requiredLeft: [], next: ['Next'], submit: [], unknownSubmit: 0, ...over });
  assert.deepEqual(decideStep([frame({ guard: 'CHALLENGE' })], 0), { action: 'stop', reason: 'CHALLENGE' });
  assert.deepEqual(decideStep([frame({})], 0, 2), { action: 'stop', reason: 'DRAFTS' });
  assert.deepEqual(decideStep([frame({})], 10), { action: 'stop', reason: 'TOO_MANY_PAGES' });
  assert.deepEqual(decideStep([frame({}), frame({ frameId: 3 })], 0), { action: 'stop', reason: 'SEVERAL_FORMS' });
  assert.deepEqual(decideStep([frame({ next: [], submit: ['Submit', 'Send'] })], 0), { action: 'stop', reason: 'SUBMIT_UNCLEAR' });
  assert.deepEqual(decideStep([frame({ next: [], submit: ['Submit'] })], 10), { action: 'review', label: 'Submit', frameId: 0, url: 'https://x/' }, 'the last page is reached even at the limit');
  assert.deepEqual(decideStep([frame({})], 0), { action: 'next', label: 'Next', frameId: 0 });
});
