/** In Chrome: the resume page's editor, CV upload, and filling the resume from a CV with the rules and with AI. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signUp, startApi } from './support/start-api.ts';
import type { Resume } from '../packages/resume/src/resume.ts';
import { toPdf } from '../packages/documents/src/document-export.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));

const CV = `Ada Okafor
ada.okafor@example.com | Lagos, Nigeria

EXPERIENCE
Software Engineer | Paystack   Jan 2022 - Present
- Built settlement APIs

SKILLS
TypeScript, Postgres

AWARDS
Best intern prize`;

async function openPage(t: test.TestContext, env: Record<string, string> = {}) {
  const { chromium } = await import('playwright');
  const api = await startApi(env);
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'resume-page@example.com');
  const [name, value] = cookie.split('=') as [string, string];
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const says = (id: string, text: string) => page.locator(`#${id}`, { hasText: text }).waitFor();
  return { api, cookie, page, errors, says };
}

test('remote or local is asked with the details and changes every saved search', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  // With no default country, local jobs need a country on the resume.
  const { api, cookie, page, errors, says } = await openPage(t, { JOBPILOT_DEFAULT_COUNTRY: 'none' });
  const searches = async () => (await (await fetch(`${api.base}/api/v1/saved-searches`, { headers: { cookie } })).json()).data as Array<{ workMode: string; location: string }>;
  await page.goto(`${api.base}/resume`);
  await says('work-where-help', 'Save a job search');
  assert.equal(await page.isDisabled('#work-where'), true);
  for (const [name, workMode] of [['Backend', 'REMOTE'], ['Frontend', '']]) {
    const made = await fetch(`${api.base}/api/v1/saved-searches`, { method: 'POST', headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: JSON.stringify({ name, query: name, workMode }) });
    assert.equal(made.status, 201, await made.text());
  }
  await page.reload();
  await says('work-where-help', 'Changes all');
  assert.equal(await page.inputValue('#work-where'), 'MIXED', 'different searches are shown as they are');
  await page.fill('#b-name', 'Ada O.');
  await page.click('#save');
  await says('status', 'Saved · version 1');
  assert.deepEqual((await searches()).map((search) => search.workMode).sort(), ['', 'REMOTE'], 'saving the name leaves them alone');
  await page.selectOption('#work-where', 'LOCAL');
  await page.click('#save');
  await says('status', 'add your country code');
  await page.fill('#b-country', 'NG');
  await page.click('#save');
  await says('status', 'Saved · version 3');
  assert.deepEqual((await searches()).map((search) => search.workMode), ['LOCAL', 'LOCAL']);
  assert.match((await page.locator('#work-where option:checked').textContent())!, /Nigeria/);
  assert.deepEqual(errors, []);
});

test('edit and save, upload a CV, then fill the resume from it', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  // A stand-in AI provider: one true job title the rules read differently, and one employer that is not in the CV.
  let aiCalls = 0;
  const model = createServer((request, response) => {
    request.resume().on('end', () => {
      aiCalls++;
      const content = JSON.stringify({ basics: { name: 'Ada Okafor' }, work: [{ name: 'Paystack', position: 'Engineer', highlights: ['Built settlement APIs'] }, { name: 'Invented Corp', position: 'Wizard' }] });
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  t.after(() => { model.closeAllConnections(); model.close(); });

  const { api, page, errors, says } = await openPage(t, { JOBPILOT_LLM_PROVIDER: 'openai-compatible', JOBPILOT_LLM_MODEL: 'fake', JOBPILOT_LLM_API_KEY: '', JOBPILOT_LLM_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1` });

  // Editor: save, reload, and see every field back.
  await page.goto(`${api.base}/resume`);
  await says('first', 'No resume yet');
  await page.fill('#b-name', 'Ada O.');
  await page.click('#save');
  await says('status', 'Saved · version 1');
  assert.equal(await page.isVisible('#first'), false);
  await page.goto(`${api.base}/resume/experience`);
  await says('status', 'Version 1');
  await page.click('#add-work');
  await page.getByLabel('Company').fill('Flutterwave');
  await page.getByLabel('Highlights (one per line)').fill('Wrote payout workers\n\nCut failures');
  assert.equal(await page.innerText('#work summary'), 'Flutterwave');

  // Leaving with edits that are not saved asks first; staying keeps them, and after saving nothing asks.
  const asked: string[] = [];
  const stay = (dialog: import('playwright').Dialog) => { asked.push(dialog.type()); void dialog.dismiss(); };
  page.on('dialog', stay);
  await page.getByRole('link', { name: 'Skills' }).click();
  await page.waitForTimeout(300);
  assert.deepEqual(asked, ['beforeunload']);
  assert.equal(await page.getByLabel('Company').inputValue(), 'Flutterwave');
  await page.click('#save');
  await says('status', 'Saved · version 2');
  await page.getByRole('link', { name: 'Skills' }).click();
  await page.waitForURL(`${api.base}/resume/skills`);
  assert.equal(asked.length, 1);
  page.off('dialog', stay);

  await says('status', 'Version 2');
  await page.fill('#skills', 'Tools: Docker, Git');
  await page.click('#save');
  await says('status', 'Saved · version 3');
  await page.reload();
  await says('status', 'Version 3');
  assert.equal(await page.inputValue('#skills'), 'Tools: Docker, Git');
  await page.goto(`${api.base}/resume`);
  await says('status', 'Version 3');
  assert.equal(await page.inputValue('#b-name'), 'Ada O.');
  await page.goto(`${api.base}/resume/experience`);
  await says('status', 'Version 3');
  assert.equal(await page.getByLabel('Company').inputValue(), 'Flutterwave');
  assert.equal(await page.getByLabel('Highlights (one per line)').inputValue(), 'Wrote payout workers\nCut failures');

  // Upload and review with the rules: nothing goes to the AI provider and nothing is saved.
  await page.goto(`${api.base}/resume/cv`);
  await says('cv-list', 'No CV uploaded yet.');
  await page.setInputFiles('#cv-file', { name: 'Ada CV.pdf', mimeType: 'application/pdf', buffer: toPdf(CV) });
  await page.click('#cv-upload');
  await says('cv-status', 'Uploaded Ada CV.pdf');
  const fill = page.getByRole('button', { name: 'Fill my resume from this CV' });
  await fill.click();
  await says('cv-import-sections', 'Software Engineer at Paystack');
  assert.match(await page.innerText('#cv-import-how'), /simple rules \(no AI/);
  await page.click('#cv-import-left summary');
  assert.match(await page.innerText('#cv-import-left-list'), /Best intern prize/);
  assert.equal(aiCalls, 0);
  await page.click('#cv-import-cancel');
  assert.equal(await page.isVisible('#cv-import'), false);

  // Read again with AI, then apply: the reviewed read is added, the invented employer is not, the user's own data stays.
  await fill.click();
  await page.click('#cv-import-ai-button');
  await says('cv-import-how', 'Your AI model read this CV');
  assert.equal(await page.isVisible('#cv-import-ai'), false, 'not offered again after an AI read');
  assert.doesNotMatch(await page.innerText('#cv-import-sections'), /Invented Corp/);
  await page.click('#cv-import-apply');
  await says('cv-status', 'Your resume was updated from your CV (version 4)');
  await page.getByRole('link', { name: 'Check your resume' }).click();
  await says('status', 'Version 4');
  assert.equal(await page.inputValue('#b-name'), 'Ada O.');
  await page.goto(`${api.base}/resume/experience`);
  await says('status', 'Version 4');
  assert.deepEqual(await page.getByLabel('Company').evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value)), ['Flutterwave', 'Paystack']);
  assert.deepEqual(await page.getByLabel('Title').evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value)), ['', 'Engineer']);
  assert.equal(aiCalls, 1);

  // Delete the CV.
  await page.goto(`${api.base}/resume/cv`);
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Delete Ada CV.pdf' }).click();
  await says('cv-list', 'No CV uploaded yet.');
  assert.deepEqual(errors, []);
});

test('saving keeps what the form does not show', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  const { api, cookie, page, errors, says } = await openPage(t);
  const call = async (method: string, body?: unknown) => {
    const response = await fetch(`${api.base}/api/v1/resume`, { method, headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    assert.equal(response.status, 200);
    return (await response.json() as { data: { resume: Resume } }).data.resume;
  };
  const resume = {
    basics: { name: 'Ada', location: { city: 'Lagos', region: 'Lagos State', countryCode: 'NG' }, profiles: [{ network: 'LinkedIn', username: 'ada', url: 'https://linkedin.com/in/ada' }, { network: 'GitLab', url: 'https://gitlab.com/ada' }] },
    work: [{ name: 'Old Co', position: 'Intern' }, { name: 'Paystack', position: 'Engineer', location: 'Remote', summary: 'Payments team', highlights: ['Built APIs'] }],
    education: [{ institution: 'University of Lagos', studyType: 'B.Sc.', startDate: '2016', endDate: '2020', score: 'First Class', courses: ['Compilers'] }],
    skills: [{ name: 'Tools', level: 'Expert', keywords: ['Docker'] }],
    projects: [{ name: 'JobPilot', highlights: ['Shipped it'] }], certificates: [{ name: 'CKA', issuer: 'CNCF' }], languages: [{ language: 'English', fluency: 'Native' }],
  };
  await call('PUT', { resume, expectedVersion: 0 });
  const before = await call('GET');

  const open = async (path: string, saved: number) => { await page.goto(api.base + path); await says('status', `Version ${saved}`); };
  const save = async (saved: number) => { await page.click('#save'); await says('status', `Saved · version ${saved}`); };
  const box = (section: string, label: string, index = 0) => page.locator(`#${section} > details`).nth(index).getByLabel(label);
  await open('/resume', 1);
  await page.fill('#b-name', 'Ada Okafor');
  await save(2);
  await open('/resume/experience', 2);
  await page.getByText('Intern, Old Co').first().click();
  await page.getByRole('button', { name: 'Remove' }).first().click(); // Old Co: the other job keeps its own details
  await save(3);
  const expected = { ...before, basics: { ...before.basics, name: 'Ada Okafor' }, work: before.work!.slice(1) };
  const sorted = (value: Resume) => ({ ...value, basics: { ...value.basics, profiles: [...value.basics!.profiles!].sort((a, b) => a.network!.localeCompare(b.network!)) } });
  assert.deepEqual(sorted(await call('GET')), sorted(expected));

  // Clearing or changing a shown field still works, and details tied to the old value go with it.
  await open('/resume', 3);
  await page.fill('#b-linkedin', '');
  await page.fill('#b-city', 'Abuja');
  await save(4);
  await open('/resume/experience', 4);
  assert.equal(await box('work', 'Location').inputValue(), 'Remote');
  await box('work', 'Highlights (one per line)').fill('');
  await save(5);
  const after = await call('GET');
  assert.deepEqual(after.basics?.profiles?.map((item) => item.network), ['GitLab']);
  assert.deepEqual(after.basics?.location, { city: 'Abuja', countryCode: 'NG' });
  assert.equal(after.work?.[0]?.highlights?.length ?? 0, 0);
  assert.equal(after.work?.[0]?.summary, 'Payments team');

  // Every section can be read, changed, added to and removed.
  await box('work', 'Summary').fill('Payouts team');
  await save(6);
  await open('/resume/skills', 6);
  assert.equal(await box('projects', 'Name').inputValue(), 'JobPilot');
  assert.equal(await box('certificates', 'Issued by').inputValue(), 'CNCF');
  assert.equal(await box('languages', 'Level').inputValue(), 'Native');
  await box('projects', 'Description').fill('Job search helper');
  await page.locator('#certificates').getByRole('button', { name: 'Remove' }).click();
  await page.click('#add-languages');
  await page.locator('#languages > details').nth(1).getByRole('textbox', { name: 'Language' }).fill('French');
  await box('languages', 'Level', 1).fill('Basic');
  // A wrong value in a folded entry: the entry opens instead of Save doing nothing.
  await box('projects', 'Link').fill('not a link');
  await page.locator('#projects summary').click();
  await page.click('#save');
  await page.waitForFunction(() => document.querySelector<HTMLDetailsElement>('#projects details')!.open);
  assert.equal(await box('projects', 'Link').evaluate((node) => node === document.activeElement), true);
  await box('projects', 'Link').fill('');
  await save(7);
  const edited = await call('GET');
  assert.equal(edited.work?.[0]?.summary, 'Payouts team');
  assert.deepEqual(edited.projects, [{ name: 'JobPilot', summary: 'Job search helper', highlights: ['Shipped it'] }]);
  assert.equal(edited.certificates, undefined);
  assert.deepEqual(edited.languages, [{ language: 'English', fluency: 'Native' }, { language: 'French', fluency: 'Basic' }]);

  // A JSON Resume file replaces everything, after a question. It names a project's text "description".
  await page.goto(`${api.base}/resume/cv`);
  await page.getByText('Replace it with a JSON Resume').click();
  await page.fill('#import-json', '{"hello":1}');
  await page.click('#import');
  await says('import-note', 'That is not a JSON Resume');
  await page.fill('#import-json', JSON.stringify({ basics: { name: 'Ada' }, projects: [{ name: 'Site', description: 'School website' }] }));
  page.once('dialog', (dialog) => void dialog.dismiss());
  await page.click('#import');
  assert.equal((await call('GET')).work?.length, 1, 'cancelled: nothing changed');
  page.once('dialog', (dialog) => void dialog.accept());
  await page.click('#import');
  await says('import-note', 'Your resume was replaced · version 8');
  const replaced = await call('GET');
  assert.deepEqual(replaced.projects, [{ name: 'Site', summary: 'School website' }]);
  assert.equal(replaced.work, undefined);
  assert.deepEqual(errors, []);
});

test('local without a country on the resume looks in the default country (Nigeria)', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  const { api, cookie, page, errors, says } = await openPage(t);
  const made = await fetch(`${api.base}/api/v1/saved-searches`, { method: 'POST', headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Backend', query: 'backend', workMode: '' }) });
  assert.equal(made.status, 201, await made.text());
  await page.goto(`${api.base}/resume`);
  await says('work-where-help', 'Changes all');
  await page.fill('#b-name', 'Ada O.');
  await page.selectOption('#work-where', 'LOCAL');
  await page.click('#save');
  await says('status', 'Saved · version 1');
  assert.match((await page.locator('#work-where option:checked').textContent())!, /Nigeria/);
  assert.deepEqual(errors, []);
});
