import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';

// The extension's fill script in real Chrome, on pages shaped like Workday's application steps.
// Skipped when no Chrome is installed (Fedora: sudo dnf install chromium).
const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const script = readFileSync(new URL('../apps/extension/fill-form.js', import.meta.url), 'utf8');

// Workday-like "My Information" step: React-style inputs that only keep a value once it is committed on blur,
// a "Select One" dropdown button, a date picker, and the Save and Continue button that must never be pressed.
const MY_INFORMATION = `<!doctype html><html><body><h2 data-automation-id="pageHeader">My Information</h2>
<script>window.committed = {}; window.pressed = 0;
document.addEventListener('focusout', (event) => { const id = event.target.getAttribute && event.target.getAttribute('data-automation-id'); if (id) window.committed[id] = event.target.value; });</script>
<div><label for="fn">First Name*</label><input id="fn" data-automation-id="legalNameSection_firstName"></div>
<div><label for="ln">Last Name*</label><input id="ln" data-automation-id="legalNameSection_lastName"></div>
<div><label for="em">Email Address*</label><input id="em" type="email" data-automation-id="email"></div>
<div><label for="ph">Phone Number*</label><input id="ph" type="tel" data-automation-id="phone-number"></div>
<div><label for="ci">City</label><input id="ci" data-automation-id="addressSection_city" value="Abuja"></div>
<div><label>Country*</label><button type="button" aria-haspopup="listbox" data-automation-id="countryDropdown">Select One</button></div>
<div><label>Available from</label><input data-automation-id="dateSectionMonth-input" placeholder="MM"></div>
<button type="button" data-automation-id="bottom-navigation-next-button" onclick="window.pressed++">Save and Continue</button>
</body></html>`;

const SIGN_IN = `<!doctype html><html><body><h2>Sign In</h2>
<label for="e">Email Address</label><input id="e" type="email" data-automation-id="email">
<label for="p">Password</label><input id="p" type="password" data-automation-id="password">
<button type="button" data-automation-id="signInSubmitButton">Sign In</button></body></html>`;

const DISCLOSURES = `<!doctype html><html><body><h2 data-automation-id="pageHeader">Voluntary Disclosures</h2>
<div data-automation-id="voluntaryDisclosuresPage"><label for="g">Gender</label><input id="g" data-automation-id="gender">
<label for="e">Email</label><input id="e" type="email"></div></body></html>`;

async function serve(pages: Record<string, string>): Promise<{ server: Server; base: string }> {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(pages[request.url ?? '/'] ?? '<!doctype html><p>not found</p>');
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  return { server, base: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}` };
}

const facts = [
  { key: 'first name', value: 'Ada' }, { key: 'last name', value: 'Obi' }, { key: 'email', value: 'ada@example.test' },
  { key: 'phone', value: '+234 800 000 0000' }, { key: 'city', value: 'Lagos' }, { key: 'gender', value: 'should never be used' },
];

test('fill script on Workday-shaped steps: commits values, skips sign-in and disclosure steps, never presses anything',
  { skip: chrome ? false : 'Chrome is not installed', timeout: 90_000 }, async () => {
    const { server, base } = await serve({ '/info': MY_INFORMATION, '/signin': SIGN_IN, '/disclosures': DISCLOSURES });
    const { localBrowser, Stagehand } = await import('@browserbasehq/stagehand');
    const browser = await localBrowser.launch({ headless: true, executablePath: chrome, ...(process.env.CI ? { chromiumSandbox: false } : {}) } as never);
    // Same attach step as packages/browser-prefill/src/stagehand-session.ts; no model is configured.
    const stagehand = await Stagehand.create({ browser } as never);
    try {
      const [page] = await browser.context.pages();
      const fill = async (path: string) => {
        await page.goto(`${base}${path}`);
        // Injected exactly as the extension does: the file, then a call with the fill data.
        return await page.evaluate(`${script}\n;jobpilotFill(${JSON.stringify(facts)})`) as {
          filled: Array<{ label: string; key: string }>; skipped: string | null; needsYou: number; workday: boolean };
      };

      const info = await fill('/info');
      assert.equal(info.skipped, null);
      assert.deepEqual(info.filled.map((item) => item.key).sort(), ['email', 'first name', 'last name', 'phone']);
      const state = await page.evaluate(`({ committed: window.committed, pressed: window.pressed, city: document.getElementById('ci').value })`) as {
        committed: Record<string, string>; pressed: number; city: string };
      assert.equal(state.committed.legalNameSection_firstName, 'Ada', 'the value is committed on blur, as Workday expects');
      assert.equal(state.committed['phone-number'], '+234 800 000 0000');
      assert.equal(state.city, 'Abuja', 'an existing value is never overwritten');
      assert.equal(state.pressed, 0, 'Save and Continue is never pressed');
      assert.equal(info.workday, false, 'served from 127.0.0.1, so not a Workday host; host detection is unit-tested');

      const signIn = await fill('/signin');
      assert.equal(signIn.skipped, 'SIGN_IN');
      assert.equal(signIn.filled.length, 0);
      assert.equal(await page.evaluate(`document.getElementById('e').value`), '', 'not even the email is typed on a sign-in page');

      const disclosures = await fill('/disclosures');
      assert.equal(disclosures.skipped, 'EQUAL_OPPORTUNITY');
      assert.equal(await page.evaluate(`document.getElementById('g').value + document.getElementById('e').value`), '');
    } finally {
      await stagehand.close().catch(() => undefined);
      await browser.close();
      server.close();
    }
  });
