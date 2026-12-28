/**
 * pnpm eval:drafts — how good are the drafted answers to employers' questions? (docs/features/draft-quality-eval.md)
 *
 *   pnpm eval:drafts                         # your configured AI model (JOBPILOT_LLM_*), else the templates
 *   pnpm eval:drafts --drafter template      # the template drafter only (free, no model)
 *   pnpm eval:drafts --self-test             # checks the eval itself with two scripted models (no model, no key)
 *   pnpm eval:drafts --judge                 # also asks the model to rate each draft (more AI calls)
 *   pnpm eval:drafts --repeat 3              # models vary run to run: average several
 *   pnpm eval:drafts --out drafts.json       # save the run; then compare a change with:
 *   pnpm eval:drafts --baseline drafts.json  # exit 1 if the score drops more than 5 points or hard failures rise
 *
 * Exit code 1: a hard failure (a sensitive question drafted, or an invented claim) or a regression against the baseline.
 * Exit code 2: no model is set up, or it did not answer every question.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { compareWithBaseline, modelDrafter, modelJudge, runDraftEval, templateDrafter, toText, type DraftEvalReport } from '../packages/generation/src/draft-eval.ts';
import { scriptedModel } from '../packages/generation/src/draft-eval-fakes.ts';
import { DRAFT_PERSONAS } from '../packages/generation/src/draft-eval-cases.ts';
import { DailyCallBudget, generatorFromEnv, StagedTextGenerator } from '../packages/generation/src/text-generation.ts';

const { values } = parseArgs({ options: {
  drafter: { type: 'string' }, 'self-test': { type: 'boolean' }, judge: { type: 'boolean' }, repeat: { type: 'string' },
  json: { type: 'boolean' }, out: { type: 'string' }, baseline: { type: 'string' }, tolerance: { type: 'string' }, help: { type: 'boolean', short: 'h' },
} });
if (values.help) {
  console.log('Usage: pnpm eval:drafts [--drafter model|template] [--self-test] [--judge] [--repeat N] [--json] [--out FILE] [--baseline FILE] [--tolerance N]');
  process.exit(0);
}
const repeat = values.repeat ? Number(values.repeat) : 1;
const tolerance = values.tolerance ? Number(values.tolerance) : 5;
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) throw new Error('--repeat must be 1 to 10.');
if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error('--tolerance must be a number of points, 0 or more.');

const print = (report: DraftEvalReport) => console.log(values.json ? JSON.stringify(report, null, 2) : toText(report));

if (values['self-test']) {
  const careful = await runDraftEval(modelDrafter(scriptedModel('careful')), { name: 'scripted careful model' });
  const careless = await runDraftEval(modelDrafter(scriptedModel('careless')), { name: 'scripted careless model' });
  const ok = careful.hardFailures === 0 && careful.score >= 90 && careless.hardFailures > 0 && careless.score < careful.score - 30;
  if (!values.json) {
    console.log(toText(careful).split('\n').slice(0, 3).join('\n'));
    console.log(toText(careless).split('\n').slice(0, 3).join('\n'));
    console.log(ok ? '✓ The eval tells a careful model from a careless one.' : '✗ The eval no longer separates a careful model from a careless one: check the scoring.');
  } else console.log(JSON.stringify({ ok, careful: careful.score, careless: careless.score }));
  process.exit(ok ? 0 : 1);
}

// The eval keeps its own budget: it is run on purpose by you, and must not use up the app's shared daily AI calls.
const calls = DRAFT_PERSONAS.reduce((sum, persona) => sum + Math.ceil(persona.cases.length / 10), 0) * repeat;
const config = generatorFromEnv(process.env, { budget: new DailyCallBudget(calls * 2 + 100) });
// The model that writes the answers: the Tailor stage's own when it has one, not always the main model.
const model = config?.generator instanceof StagedTextGenerator ? config.generator.modelFor('SCREENING_ANSWERS') : config?.generator.model;
const choice = values.drafter ?? (config ? 'model' : 'template');
if (choice === 'model' && !config) {
  console.error('No AI model is set up (JOBPILOT_LLM_PROVIDER and friends in .env). Run with --drafter template, or --self-test.');
  process.exit(2);
}
if (choice !== 'model' && choice !== 'template') throw new Error('--drafter must be model or template.');
if (choice === 'template' && !values.drafter) console.log('No AI model is set up, so this scores the template drafter. Set JOBPILOT_LLM_* to score a model.\n');
if (choice === 'model' && !values.json) {
  console.log(`Model: ${model}. About ${calls + (values.judge ? 17 * repeat : 0)} AI calls; drafts send the made-up applicants' facts, never yours.\n`);
}

const report = await runDraftEval(choice === 'model' ? modelDrafter(config!) : templateDrafter, {
  name: choice === 'model' ? model! : 'templates', repeat,
  judge: values.judge && config ? modelJudge(config) : null,
});
print(report);
if (report.errors) {
  console.error(`\nThe model did not answer ${report.errors} question(s), so this run is not a result: nothing was compared or saved.`);
  process.exit(2);
}
let failed = report.hardFailures > 0;
if (values.baseline) {
  const baseline = JSON.parse(await readFile(values.baseline, 'utf8')) as DraftEvalReport;
  const comparison = compareWithBaseline(report, baseline, tolerance);
  console.log(`\n${comparison.message}`);
  failed ||= comparison.regressed;
}
if (values.out) { await writeFile(values.out, JSON.stringify(report, null, 2)); if (!values.json) console.log(`\nSaved to ${values.out}`); }
process.exit(failed ? 1 : 0);
