/** In Chrome: the resume page's editor, CV upload, and filling the resume from a CV with the rules and with AI. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signUp, startApi } from './support/start-api.ts';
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

  const { chromium } = await import('playwright');
  const api = await startApi({ JOBPILOT_LLM_PROVIDER: 'openai-compatible', JOBPILOT_LLM_MODEL: 'fake', JOBPILOT_LLM_API_KEY: '', JOBPILOT_LLM_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1` });
  t.after(() => api.stop());
  const [name, value] = (await signUp(api.base, 'resume-page@example.com')).split('=') as [string, string];
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const says = (id: string, text: string) => page.locator(`#${id}`, { hasText: text }).waitFor();

  // Editor: save, reload, and see every field back.
  await page.goto(`${api.base}/resume`);
  await says('status', 'No resume yet');
  await page.fill('#b-name', 'Ada O.');
  await page.click('#add-work');
  await page.getByLabel('Company').fill('Flutterwave');
  await page.getByLabel('Highlights (one per line)').fill('Wrote payout workers\n\nCut failures');
  await page.fill('#skills', 'Tools: Docker, Git');
  await page.click('#save');
  await says('status', 'Saved · version 1');
  await page.reload();
  await says('status', 'Version 1');
  assert.equal(await page.inputValue('#b-name'), 'Ada O.');
  assert.equal(await page.getByLabel('Company').inputValue(), 'Flutterwave');
  assert.equal(await page.getByLabel('Highlights (one per line)').inputValue(), 'Wrote payout workers\nCut failures');
  assert.equal(await page.inputValue('#skills'), 'Tools: Docker, Git');

  // Upload and review with the rules: nothing goes to the AI provider and nothing is saved.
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
  await says('cv-status', 'Your resume was updated from your CV (version 2)');
  await says('status', 'Version 2');
  assert.equal(await page.inputValue('#b-name'), 'Ada O.');
  assert.deepEqual(await page.getByLabel('Company').evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value)), ['Flutterwave', 'Paystack']);
  assert.deepEqual(await page.getByLabel('Title').evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value)), ['', 'Engineer']);
  assert.equal(aiCalls, 1);

  // Delete the CV.
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Delete Ada CV.pdf' }).click();
  await says('cv-list', 'No CV uploaded yet.');
  assert.deepEqual(errors, []);
});
