/** A form that behaves like Greenhouse's job board (checked against live postings, 2026-12-13), filled in real Chrome. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStagehandSession } from '../packages/browser-prefill/src/stagehand-session.ts';
import { pickOption } from '../packages/browser-prefill/src/stagehand-options.ts';
import { PREFILL_CONSENT_SCOPE, runPrefillRehearsal } from '../packages/browser-prefill/src/prefill-rehearsal.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));

// The traps: a dropdown keeps nothing unless an option is clicked, opens only on a click, and has a hidden "required"
// helper input until it is answered; the phone box answers Country by itself; Country then shows only its dialling code;
// the upload box is replaced by the file name; and the page wipes what was typed before it finished starting up.
const FORM = `<!doctype html><html><body><form method="post" action="/submitted">
<label for="first_name">First Name*</label><input id="first_name" aria-required="true">
<div class="dd" data-id="country" data-label="Country*" data-options="Niger +227|Nigeria +234|Ghana +233"></div>
<label for="phone">Phone*</label><input id="phone" type="tel" aria-required="true">
<div class="dd" data-id="candidate-location" data-label="Location (City)*" data-async="1" data-options="Lagos, Nigeria|Lagos Island, Lagos, Nigeria|Lagos, Faro, Portugal"></div>
<div role="group" aria-required="true"><div>Resume/CV*</div><div class="up"><label for="resume">Attach</label><input id="resume" type="file"></div></div>
<label for="q1">LinkedIn Profile</label><input id="q1">
<div class="dd" data-id="q2" data-label="Are you willing to relocate to the job's location?*" data-options="Yes|No"></div>
<div class="dd" data-id="q3" data-label="Do you require visa sponsorship?*" data-options="Yes|No"></div>
<button type="submit">Submit application</button></form>
<script>
const answer = {};
for (const box of document.querySelectorAll('.dd')) {
  const { id, label, options, async: slow } = box.dataset;
  box.innerHTML = '<label id="' + id + '-label" for="' + id + '">' + label + '</label><div class="control"><span class="value"></span><input id="' + id + '" role="combobox" aria-autocomplete="list" aria-required="true" aria-labelledby="' + id + '-label"></div><input class="helper" required aria-hidden="true" tabindex="-1">';
  const input = box.querySelector('#' + id);
  const close = () => { box.querySelector('[role=listbox]')?.remove(); input.removeAttribute('aria-controls'); };
  box.choose = (text) => { answer[id] = text; box.querySelector('.value').textContent = text.replace(/^.* (?=\\+\\d+$)/, ''); box.querySelector('.helper')?.remove(); input.value = ''; close(); };
  const open = () => {
    close();
    const list = document.createElement('div'); list.setAttribute('role', 'listbox'); list.id = id + '-listbox'; input.setAttribute('aria-controls', list.id); box.append(list);
    const show = () => { for (const text of options.split('|')) if (text.toLowerCase().includes(input.value.toLowerCase()) && !(slow && !input.value)) {
      const option = document.createElement('div'); option.setAttribute('role', 'option'); option.textContent = text;
      option.addEventListener('mousedown', (event) => event.preventDefault()); option.addEventListener('click', () => box.choose(text)); list.append(option); } };
    slow ? setTimeout(show, 600) : show();
  };
  input.addEventListener('mousedown', open);
  input.addEventListener('input', () => { if (box.querySelector('[role=listbox]')) open(); });
  input.addEventListener('blur', () => { input.value = ''; close(); });
}
setTimeout(() => { const early = document.getElementById('first_name'); const fresh = early.cloneNode(); fresh.value = ''; early.replaceWith(fresh); }, 1500);
document.getElementById('phone').addEventListener('input', (event) => { if (event.target.value.startsWith('+234')) document.querySelector('[data-id=country]').choose('Nigeria +234'); });
document.getElementById('resume').addEventListener('change', (event) => { const name = event.target.files[0].name; setTimeout(() => { document.querySelector('.up').innerHTML = '<p>' + name + '</p>'; }, 300); });
</script></body></html>`;

async function fill(facts: Array<[string, string]>) {
  let posts = 0;
  const server = createServer((request, response) => { if (request.method === 'POST') posts++; response.setHeader('content-type', 'text/html; charset=utf-8'); response.end(FORM); }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const resumePath = join(mkdtempSync(join(tmpdir(), 'jobpilot-greenhouse-')), 'ada-cv.pdf');
  writeFileSync(resumePath, '%PDF-1.4\n% test\n');
  const posting = 'https://job-boards.greenhouse.io/acme/jobs/123';
  try {
    const run = await runPrefillRehearsal({
      userId: 'u1', sessionId: 's1', jobUrl: posting, enabledAdapters: new Set(['greenhouse-rehearsal']), materials: { resumePath },
      consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: new Date().toISOString() },
      facts: facts.map(([key, value]) => ({ key, value, verified: true })),
    }, async () => {
      const real = await openStagehandSession({ executablePath: chrome, headless: true, disableSandbox: Boolean(process.env.CI) });
      return { ...real, open: async () => { await real.open(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`); return { finalUrl: posting }; } };
    });
    assert.equal(posts, 0, 'nothing is ever submitted');
    return { run, by: (label: string) => run.fields.find((field) => field.label.startsWith(label))! };
  } finally { server.close(); }
}
const PERSON: Array<[string, string]> = [['first name', 'Ada'], ['phone', '+234 800 000 0000'], ['city', 'Lagos'], ['linkedin', 'https://www.linkedin.com/in/ada']];

test('a dropdown option is picked only when exactly one fits', () => {
  assert.equal(pickOption(['Niger +227', 'Nigeria +234'], 'Nigeria'), 1);
  assert.equal(pickOption(['Austin, Texas, United States', 'Austin, Quebec, Canada'], 'Austin, United States'), 0);
  assert.equal(pickOption(['Austin, Texas, United States', 'Austin, Minnesota, United States'], 'Austin, United States'), -1, 'two fit');
  assert.equal(pickOption(['Not sure', 'Yes'], 'No'), -1, 'part of a word is not a match');
  assert.equal(pickOption(['Yes, I am', 'No'], 'Yes'), 0);
  assert.equal(pickOption(['Yes, with a visa', 'Yes, without'], 'Yes'), -1, 'which yes is the user\'s to say');
  assert.equal(pickOption(['Not sure', 'None'], 'no'), -1);
  assert.equal(pickOption(['Lagos, Lagos State, Nigeria'], 'Lagos'), 0);
  assert.equal(pickOption([], 'Yes'), -1);
});

test('Greenhouse-style form: every field the facts cover is filled, and fields after a layout change still are', { skip: !chrome && 'no Chrome on this machine', timeout: 90_000 }, async () => {
  const { run, by } = await fill([...PERSON, ['country', 'Nigeria'], ['location', 'Lagos, Lagos, NG']]);
  for (const label of ['First Name', 'Country', 'Phone', 'Location (City)', 'Attach', 'LinkedIn']) assert.equal(by(label).verified, true, `${label}: ${by(label).reason}`);
  assert.equal(by('Attach').required, true, 'the upload is required when its group says so');
  assert.ok(run.fields.every((field) => field.label), 'hidden dropdown helpers are not listed as fields');
  for (const label of ['Are you willing', 'Do you require visa']) assert.deepEqual([by(label).verified, by(label).status], [false, 'NEEDS_USER_INPUT'], `${label} stays with the user`);
  assert.equal(run.status, 'NEEDS_USER_INPUT');
});

test('Greenhouse-style form: an ambiguous place is left for the user, never guessed', { skip: !chrome && 'no Chrome on this machine', timeout: 90_000 }, async () => {
  const { by } = await fill(PERSON); // no country: "Lagos" is in Nigeria and Portugal
  assert.deepEqual([by('Location (City)').verified, by('Location (City)').status], [false, 'NEEDS_USER_INPUT']);
  assert.equal(by('LinkedIn').verified, true, 'and the fields after it are still filled');
});
