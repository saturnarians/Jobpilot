#!/usr/bin/env -S node --experimental-strip-types
/**
 * One-person CLI: fill one public Greenhouse/Lever form on your own machine. By default it never submits.
 *
 *   pnpm prefill:rehearse --url <posting-url> --facts ./my-facts.json [--resume ./cv.pdf] [--cover-letter ./letter.txt]
 *     [--answers ./answers.json] [--headful] --i-consent [--submit --i-consent-submit]
 *
 * my-facts.json: [{ "key": "full name", "value": "Ada Lovelace", "verified": true }, ...]
 * answers.json (optional): [{ "question": "How did you hear about us?", "answer": "LinkedIn" },
 *                           { "category": "VISA_SPONSORSHIP", "answer": "No" }, ...]
 * --submit clicks submit only when every field is filled and verified, then waits for a confirmation page.
 * With --headful, a verification check (CAPTCHA) waits up to 3 minutes for you to solve it in the window.
 * Writes a screenshot next to the facts file and prints a field-by-field report.
 * On Fedora: sudo dnf install chromium (or Google Chrome), then set JOBPILOT_CHROME_PATH if it is not found.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openStagehandSession, stagehandOptionsFromEnv } from '../packages/browser-prefill/src/stagehand-session.ts';
import { PREFILL_CONSENT_SCOPE, SUBMIT_CONSENT_SCOPE, runPrefillRehearsal, type PrefillAdapterId } from '../packages/browser-prefill/src/prefill-rehearsal.ts';
import type { PlanFact } from '../packages/browser-prefill/src/field-plan.ts';
import { normalizeQuestion } from '../packages/browser-prefill/src/autopilot.ts';

const { values } = parseArgs({
  options: {
    url: { type: 'string' }, facts: { type: 'string' }, resume: { type: 'string' }, 'cover-letter': { type: 'string' },
    headful: { type: 'boolean', default: false }, 'i-consent': { type: 'boolean', default: false }, 'ai-lookups': { type: 'string', default: '0' },
    answers: { type: 'string' }, submit: { type: 'boolean', default: false }, 'i-consent-submit': { type: 'boolean', default: false },
  },
});
if (!values.url || !values.facts) {
  console.error('Usage: pnpm prefill:rehearse --url <greenhouse-or-lever-url> --facts <facts.json> [--resume <cv.pdf>] [--cover-letter <file>] [--headful] --i-consent');
  process.exit(2);
}
if (!values['i-consent']) {
  console.error('Pass --i-consent to confirm you allow JobPilot to fill (never submit) this form with your facts.');
  process.exit(2);
}

const factsPath = resolve(values.facts);
const facts = JSON.parse(readFileSync(factsPath, 'utf8')) as PlanFact[];
if (!Array.isArray(facts) || facts.some((fact) => typeof fact?.key !== 'string' || typeof fact?.value !== 'string')) {
  console.error('Facts file must be a JSON array of { key, value, verified }.');
  process.exit(2);
}
const resumePath = values.resume ? resolve(values.resume) : undefined;
if (resumePath && !existsSync(resumePath)) { console.error(`Resume not found: ${resumePath}`); process.exit(2); }
const coverLetter = values['cover-letter'] ? readFileSync(resolve(values['cover-letter']), 'utf8') : undefined;
if (values.submit && !values['i-consent-submit']) { console.error('Pass --i-consent-submit to confirm JobPilot may submit this application for you.'); process.exit(2); }
// Your own machine: saved answers are read from your file, so no server encryption key is involved.
const answers = values.answers ? (JSON.parse(readFileSync(resolve(values.answers), 'utf8')) as Array<{ question?: string; category?: string; answer: string }>)
  .map((item) => ({ question: item.question ? normalizeQuestion(item.question) : null, category: (item.category ?? null) as never, answer: String(item.answer ?? '') })) : [];

const options = stagehandOptionsFromEnv();
if (values.headful) options.headless = false;
if (values.submit) options.allowSubmit = true;
const sessionId = 'cli';
const userId = process.env.USER ?? 'local';
const run = await runPrefillRehearsal({
  userId, sessionId, jobUrl: values.url,
  consent: { userId, sessionId, scope: PREFILL_CONSENT_SCOPE, consentedAt: new Date().toISOString() },
  facts: facts.map((fact) => ({ key: fact.key, value: fact.value, verified: fact.verified === true })),
  materials: { resumePath, coverLetter },
  // The CLI is the operator's own machine, so both adapters are allowed here.
  enabledAdapters: new Set<PrefillAdapterId>(['greenhouse-rehearsal', 'lever-rehearsal']),
  aiLookupLimit: Number(values['ai-lookups']) || 0,
  answers,
  // On your own machine the flags follow what you asked for on the command line.
  flags: { reuseAnswers: answers.length > 0, sensitiveDefaults: answers.length > 0, atsLogin: false, submit: values.submit, submitAdapters: new Set<PrefillAdapterId>(['greenhouse-rehearsal', 'lever-rehearsal']) },
  mode: values.submit ? 'SUBMIT' : 'REHEARSAL',
  submitConsent: values.submit ? { userId, sessionId, scope: SUBMIT_CONSENT_SCOPE, consentedAt: new Date().toISOString() } : null,
  humanChallengeWaitMs: values.headful ? 180_000 : 0,
}, () => openStagehandSession(options));

console.log(`\n${run.status}: ${run.reason}\nForm: ${run.formUrl ?? '-'}\nSubmitted: ${run.submitted}\n`);
for (const field of run.fields) {
  const mark = field.verified ? 'OK ' : field.status === 'NEEDS_USER_INPUT' ? 'YOU' : '-  ';
  console.log(`${mark} ${field.required ? '*' : ' '} ${field.label.slice(0, 50).padEnd(50)} ${field.status}${field.locatedByAi ? ' (AI)' : ''} — ${field.reason}`);
}
if (run.screenshot) {
  const shot = join(dirname(factsPath), `prefill-rehearsal-${Date.now()}.png`);
  writeFileSync(shot, run.screenshot);
  console.log(`\nScreenshot: ${shot}`);
}
process.exitCode = run.status === 'FAILED' ? 1 : 0;
