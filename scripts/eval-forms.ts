/**
 * `pnpm eval:forms`: measure form filling on live public postings with a made-up applicant. Never submits.
 *
 *   pnpm eval:forms --from-db 25                         25 recent collected postings, spread across every portal JobPilot collects
 *   pnpm eval:forms --urls eval/urls.txt                 one application or posting URL per line
 *   pnpm eval:forms --urls eval/urls.txt --ai            also use AI field mapping (JOBPILOT_LLM_* model)
 *   pnpm eval:forms --urls eval/urls.txt --drafts        also AI-draft open questions ("Why us?") from made-up career facts
 *   pnpm eval:forms --urls eval/urls.txt --generic       also try forms on other public sites
 *   pnpm eval:forms --score eval-out/<run>/report.json   recompute after marking wrong fields
 *
 * Covers every portal in ats-portals.ts. With the made-up applicant JobPilot follows Apply links into forms but never
 * clicks Next on multi-page forms (a site's own Next button could send the form); those report only their first page.
 *
 * Writes eval-out/<timestamp>/report.md, report.json and screenshots. Needs Chrome
 * (Fedora: sudo dnf install chromium, JOBPILOT_CHROME_PATH=/usr/bin/chromium-browser).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openStagehandSession, stagehandOptionsFromEnv } from '../packages/browser-prefill/src/stagehand-session.ts';
import { EVAL_STORY, parseUrlList, runEval, score, toMarkdown, type EvalReport } from '../packages/browser-prefill/src/fill-eval.ts';
import { generateScreeningAnswers } from '../packages/generation/src/text-generation.ts';
import { SENSITIVE_QUESTION } from '../packages/matching/src/matching.ts';
import { createAiFieldMapper } from '../packages/browser-prefill/src/ai-field-map.ts';
import { generatorFromEnv } from '../packages/generation/src/text-generation.ts';
import { validateJobUrl } from '../packages/extraction/src/public-job-fetch.ts';
import { PREFILL_ADAPTERS, type PrefillAdapterId } from '../packages/browser-prefill/src/prefill-rehearsal.ts';
import { ATS_PORTALS } from '../packages/browser-prefill/src/ats-portals.ts';

const { values } = parseArgs({ options: {
  urls: { type: 'string' }, 'from-db': { type: 'string' }, score: { type: 'string' }, out: { type: 'string' }, ai: { type: 'boolean', default: false },
  drafts: { type: 'boolean', default: false },
  generic: { type: 'boolean', default: false }, delay: { type: 'string', default: '4000' }, help: { type: 'boolean', short: 'h', default: false },
} });

if (values.help || (!values.urls && !values.score && !values['from-db'])) {
  process.stdout.write('Usage: pnpm eval:forms --from-db N | --urls FILE [--ai] [--drafts] [--generic] [--out DIR] [--delay MS]\n       pnpm eval:forms --score report.json\n');
  process.exit(values.help ? 0 : 2);
}

if (values.score) {
  const path = resolve(values.score);
  const report = score(JSON.parse(readFileSync(path, 'utf8')) as EvalReport);
  writeFileSync(path, JSON.stringify(report, null, 2));
  writeFileSync(path.replace(/\.json$/, '.md'), toMarkdown(report));
  const pct = (value: number | null) => value === null ? 'not reviewed' : `${Math.round(value * 100)}%`;
  process.stdout.write(`Correct: ${pct(report.total.accuracy)} over ${report.total.reviewedRuns} reviewed forms; filled ${pct(report.total.coverage)} of fields needing an answer.\n`);
  process.exit(0);
}

const urls = values['from-db'] ? await fromDatabase(Number(values['from-db'])) : parseUrlList(readFileSync(resolve(values.urls!), 'utf8'));
if (!urls.length) { process.stderr.write('No URLs in the file.\n'); process.exit(2); }
const delayMs = Math.max(1000, Number(values.delay) || 4000);
const out = resolve(values.out ?? join('eval-out', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)));
mkdirSync(out, { recursive: true });
const resumePath = join(out, 'testa-evalworth-cv.pdf');
writeFileSync(resumePath, '%PDF-1.4\n% JobPilot evaluation CV for a made-up applicant (Testa Evalworth). Not a real person.\n');
const mapper = values.ai ? createAiFieldMapper(generatorFromEnv()) : null;
if (values.ai && !mapper) { process.stderr.write('--ai needs JOBPILOT_LLM_PROVIDER and JOBPILOT_LLM_MODEL (docs/llm-strategy.md).\n'); process.exit(2); }
// --drafts: the same grounded generator as production, over made-up facts; answers that cite nothing are dropped.
const draftModel = values.drafts ? generatorFromEnv() : null;
if (values.drafts && !draftModel) { process.stderr.write('--drafts needs JOBPILOT_LLM_PROVIDER and JOBPILOT_LLM_MODEL (docs/llm-strategy.md).\n'); process.exit(2); }
const keyOf = new Map(EVAL_STORY.map((fact) => [fact.id, fact.key]));
const draftAnswersFor = draftModel ? (_url: string, site: string) => async (questions: string[]) => {
  const result = await generateScreeningAnswers(draftModel, { title: 'this role', company: site, description: null }, questions, EVAL_STORY,
    (question) => SENSITIVE_QUESTION.test(question));
  return result.answers.flatMap((answer, index) => answer.status === 'DRAFTED' && answer.answer && answer.factIds.length
    ? [{ index, text: answer.answer, factKeys: answer.factIds.map((id) => keyOf.get(id) ?? id) }] : []);
} : null;

const adapters = new Set<PrefillAdapterId>(PREFILL_ADAPTERS.filter((id) => id !== 'generic-rehearsal' || values.generic));
const report = await runEval(urls, {
  // Made-up applicant: into the form, but never past its first page (see the header).
  openSession: () => openStagehandSession({ ...stagehandOptionsFromEnv(), allowSubmit: false, navigate: 'entry' }),
  enabledAdapters: adapters,
  isPublicUrl: async (url) => { try { await validateJobUrl(url); return true; } catch { return false; } },
  mapFields: mapper, draftAnswersFor, resumePath, delayMs,
  saveScreenshot: async (index, site, image) => {
    const name = `${String(index + 1).padStart(2, '0')}-${site.replace(/[^a-z0-9.-]/gi, '_')}.png`;
    writeFileSync(join(out, name), image);
    return name;
  },
  log: (line) => process.stdout.write(`${line}\n`),
});
writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2));
writeFileSync(join(out, 'report.md'), toMarkdown(report));
const pct = (value: number | null) => value === null ? '–' : `${Math.round(value * 100)}%`;
process.stdout.write(`\n${report.total.runs} forms: filled ${pct(report.total.coverage)} of fields needing an answer; ${report.total.blocked} blocked, ${report.total.failed} failed.\n`
  + `Report: ${join(out, 'report.md')}\nMark wrong fields in report.json, then: pnpm eval:forms --score ${join(out, 'report.json')}\n`);

/** Recent collected postings on the portals JobPilot fills, taken in turn from each portal so one doesn't dominate. */
async function fromDatabase(count: number): Promise<string[]> {
  if (!Number.isInteger(count) || count < 1 || count > 200) { process.stderr.write('--from-db takes a number from 1 to 200.\n'); process.exit(2); }
  const { SqliteStore } = await import('../packages/persistence/src/sqlite-store.ts');
  const store = new SqliteStore();
  try {
    // One list per portal: its exact hosts and its company subdomains (https://<company>.<suffix>/...).
    const patterns = ATS_PORTALS.map((portal) => [...(portal.hosts ?? []).map((host) => `https://${host}/%`), ...(portal.tenantOf ?? []).map((suffix) => `https://%.${suffix}/%`)]);
    const lists = await Promise.all(patterns.map(async (names) => (await store.query<{ url: string }>(
      `SELECT COALESCE(apply_url, source_url) AS url FROM jobs WHERE active = 1 AND (${names.map((_, i) => `COALESCE(apply_url, source_url) LIKE $${i + 1}`).join(' OR ')})
       ORDER BY COALESCE(posted_at, last_seen_at) DESC LIMIT $${names.length + 1}`, [...names, count])).map((row) => row.url)));
    const picked: string[] = [];
    for (let i = 0; picked.length < count && lists.some((list) => i < list.length); i++) for (const list of lists) if (list[i] && picked.length < count) picked.push(list[i]);
    if (!picked.length) { process.stderr.write('No collected jobs on a portal JobPilot fills yet. Run pnpm collect first.\n'); process.exit(2); }
    return picked;
  } finally { store.close(); }
}
