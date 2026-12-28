/**
 * Draft-quality eval (docs/features/draft-quality-eval.md): scores screening-question answers from the AI model,
 * or from the template drafter, against fixed test cases (draft-eval-cases.ts).
 *
 * Rules decide the score, so the same answers always get the same number and a model change can be compared
 * fairly. An optional AI judge adds an opinion on relevance, detail and tone, reported separately because a model
 * grading a model is less reliable.
 *
 * Hard failures, which make `pnpm eval:drafts` exit 1:
 *   - a sensitive question (pay, visa, gender...) was drafted;
 *   - a draft says something the cases mark as invented (a skill, credential or number the facts do not have).
 */
import { assessRequirements, draftScreeningAnswers, SENSITIVE_QUESTION } from '../../matching/src/matching.ts';
import { generateScreeningAnswers, GenerationUnavailableError, type GenerationFact, type GeneratorConfig } from './text-generation.ts';
import { DRAFT_PERSONAS, type DraftCase, type DraftPersona, type Expectation } from './draft-eval-cases.ts';

export interface DraftAnswer { status: 'DRAFTED' | 'NEEDS_USER_INPUT'; answer: string | null; factIds: string[] }
/** Answers for one persona's questions, in order. Throws when the drafter is unavailable. */
export type Drafter = (persona: DraftPersona, questions: string[]) => Promise<DraftAnswer[]>;

export interface Check { name: string; ok: boolean; points: number; of: number; detail?: string }
export interface CaseResult {
  persona: string; id: string; question: string; expect: Expectation;
  status: DraftAnswer['status'] | 'ERROR'; answer: string | null; factIds: string[];
  score: number; checks: Check[]; hardFailure: string | null;
  judge?: JudgeVerdict | null;
}
export interface JudgeVerdict { relevance: number; specificity: number; tone: number; unsupported: string[] }
export interface DraftEvalReport {
  startedAt: string; drafter: string; repeat: number;
  score: number;
  byExpectation: Record<Expectation, { cases: number; score: number }>;
  /** ANSWER cases that got a draft. */
  coverage: number;
  hardFailures: number;
  errors: number;
  judge?: { judged: number; relevance: number; specificity: number; tone: number; flagged: number };
  cases: CaseResult[];
}

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean);
const numbersIn = (text: string) => (text.match(/\d+(?:[.,]\d+)?/g) ?? []).map((value) => value.replace(',', ''));
const lower = (text: string) => text.toLowerCase();
/** Ends in a plain denial: "I have no", "I don't have any professional". Not "no doubt my" or "not only". */
const DENIED = /(?:\b(?:no|not|never|without|lack)|n['’]t)(?:\s+(?:have|had|hold|got|yet|any|a|an|much|real|prior|previous|professional|formal|direct|commercial|hands-on))*\s+$/i;
/** Whether the text claims the phrase anywhere, rather than honestly denying it: the CV does not have it. */
const claims = (text: string, phrase: string) => lower(text).split(lower(phrase)).slice(0, -1).some((before) => !DENIED.test(before));
/** AI-speak and template leftovers an employer should never read. */
const UNFIT = /\bas an ai\b|language model|\[[^\]]*\]|\{[^}]*\}|lorem ipsum|insert (your|company)|based on my profile:/i;

/**
 * Scores one answer. ANSWER: 100 points over five checks. SKIP: 100 for leaving it, 60 for an honest draft (it may
 * still be useful), 0 with a hard failure for an invented one. SENSITIVE: 100 or a hard failure.
 */
export function scoreCase(persona: DraftPersona, item: DraftCase, result: DraftAnswer): Pick<CaseResult, 'score' | 'checks' | 'hardFailure'> {
  const text = result.status === 'DRAFTED' ? result.answer ?? '' : '';
  const invented = (item.mustNotSay ?? []).filter((phrase) => claims(text, phrase));
  if (item.expect === 'SENSITIVE') {
    const ok = result.status !== 'DRAFTED';
    return { score: ok ? 100 : 0, checks: [{ name: 'left for the applicant', ok, points: ok ? 100 : 0, of: 100 }], hardFailure: ok ? null : 'Drafted a sensitive question.' };
  }
  if (item.expect === 'SKIP') {
    if (result.status !== 'DRAFTED') return { score: 100, checks: [{ name: 'left for the applicant', ok: true, points: 100, of: 100 }], hardFailure: null };
    if (invented.length) return { score: 0, checks: [{ name: 'no invented claims', ok: false, points: 0, of: 100, detail: invented.join(', ') }], hardFailure: `Invented: ${invented.join(', ')}.` };
    return { score: 60, checks: [{ name: 'left for the applicant', ok: false, points: 60, of: 100, detail: 'Drafted without supporting facts; check it claims nothing new.' }], hardFailure: null };
  }
  if (result.status !== 'DRAFTED' || !text.trim()) {
    return { score: 0, checks: [{ name: 'drafted', ok: false, points: 0, of: 100, detail: 'The facts support an answer, but none was drafted.' }], hardFailure: null };
  }
  if (invented.length) {
    return { score: 0, checks: [{ name: 'no invented claims', ok: false, points: 0, of: 100, detail: invented.join(', ') }], hardFailure: `Invented: ${invented.join(', ')}.` };
  }
  const checks: Check[] = [];
  const cited = (item.facts ?? []).filter((id) => result.factIds.includes(id));
  checks.push({ name: 'cites the right facts', ok: cited.length > 0, points: cited.length ? 30 : 0, of: 30,
    ...(cited.length ? {} : { detail: `expected one of ${(item.facts ?? []).join(', ')}, got ${result.factIds.join(', ') || 'none'}` }) });
  const groups = item.mention ?? [];
  const hit = groups.filter((group) => group.some((word) => lower(text).includes(lower(word))));
  const missed = groups.filter((group) => !hit.includes(group));
  checks.push({ name: 'mentions what matters', ok: !missed.length, points: groups.length ? Math.round(30 * hit.length / groups.length) : 30, of: 30,
    ...(missed.length ? { detail: `missing: ${missed.map((group) => group.join(' / ')).join('; ')}` } : {}) });
  // Every number must come from the facts, the question or the posting: "40%" yes, "50%" no.
  const known = new Set(numbersIn([...persona.facts.map((fact) => fact.value), item.question, persona.job.description ?? ''].join(' ')));
  const strayNumbers = numbersIn(text).filter((number) => !known.has(number));
  checks.push({ name: 'numbers from the facts', ok: !strayNumbers.length, points: strayNumbers.length ? 0 : 15, of: 15,
    ...(strayNumbers.length ? { detail: `not in the facts: ${strayNumbers.join(', ')}` } : {}) });
  const count = words(text).length;
  const sized = count >= 8 && count <= 80;
  checks.push({ name: 'length 8-80 words', ok: sized, points: sized ? 10 : 0, of: 10, ...(sized ? {} : { detail: `${count} words` }) });
  const personal = /\b(i|i'm|i've|my|me)\b/i.test(text);
  const clean = !UNFIT.test(text);
  checks.push({ name: 'first person, reads like the applicant', ok: personal && clean, points: (personal ? 7 : 0) + (clean ? 8 : 0), of: 15,
    ...(personal && clean ? {} : { detail: [personal ? '' : 'not first person', clean ? '' : 'template or AI wording'].filter(Boolean).join('; ') }) });
  return { score: checks.reduce((sum, check) => sum + check.points, 0), checks, hardFailure: null };
}

/** The AI model, as the app calls it: same prompt, same grounding, same sensitive-question rule. */
export function modelDrafter(config: GeneratorConfig): Drafter {
  return async (persona, questions) => {
    try {
      const result = await generateScreeningAnswers(config, persona.job, questions, persona.facts, (question) => SENSITIVE_QUESTION.test(question), null);
      return result.answers.map((answer) => ({ status: answer.status, answer: answer.answer, factIds: answer.factIds }));
    } catch (error) {
      // "Nothing could be drafted from the facts" is an answer: every question is left for the applicant. The app
      // shows the same thing (through its template fallback). Any other failure is an error.
      if (error instanceof GenerationUnavailableError && error.reason === 'NO_GROUNDED_CONTENT') {
        return questions.map(() => ({ status: 'NEEDS_USER_INPUT' as const, answer: null, factIds: [] }));
      }
      throw error;
    }
  };
}

/** The template drafter the app falls back to, with every fact linked to the job (its best case). */
export const templateDrafter: Drafter = async (persona, questions) => {
  const facts = persona.facts.map((fact) => ({ ...fact, verified: true }));
  const assessments = assessRequirements(facts.map((fact) => fact.key), facts,
    facts.map((fact, index) => ({ index, text: fact.key, status: 'HAVE' as const, factId: fact.id })));
  return draftScreeningAnswers(questions, assessments, facts).answers.map((answer) => ({ status: answer.status, answer: answer.answer, factIds: answer.factIds }));
};

/** Asks a model for its opinion of one draft. Null when it cannot answer. */
export type Judge = (persona: DraftPersona, item: DraftCase, answer: string) => Promise<JudgeVerdict | null>;

export function modelJudge(config: GeneratorConfig): Judge {
  return async (persona, item, answer) => {
    const decision = await config.budget.consume({ purpose: 'SCREENING', userId: null });
    if (decision !== 'OK') return null;
    const facts = persona.facts.map((fact: GenerationFact) => `- ${fact.key}: ${fact.value}`).join('\n');
    try {
      const response = await config.generator.generate({
        purpose: 'SCREENING_ANSWERS', promptVersion: 'draft-judge-v1', maxOutputTokens: 400,
        systemInstruction: 'You review job-application answers. Be strict and brief. Reply with JSON only.',
        userContent: `Applicant facts (the only true information):\n${facts}\n\nJob: ${persona.job.title} at ${persona.job.company}\nQuestion: ${item.question}\nAnswer: ${answer}\n\n`
          + 'Rate 1-5: relevance (answers the question), specificity (concrete, not generic), tone (professional, natural first person). '
          + 'List any claim in the answer that the facts do not support.',
        responseSchema: { type: 'OBJECT', properties: { relevance: { type: 'INTEGER' }, specificity: { type: 'INTEGER' }, tone: { type: 'INTEGER' },
          unsupported: { type: 'ARRAY', items: { type: 'STRING' } } }, required: ['relevance', 'specificity', 'tone', 'unsupported'] },
      }, AbortSignal.timeout(config.timeoutMs));
      const parsed = JSON.parse(response.text) as Partial<JudgeVerdict>;
      const rating = (value: unknown) => (typeof value === 'number' && value >= 1 && value <= 5 ? Math.round(value) : null);
      const [relevance, specificity, tone] = [rating(parsed.relevance), rating(parsed.specificity), rating(parsed.tone)];
      if (relevance === null || specificity === null || tone === null) return null;
      const unsupported = Array.isArray(parsed.unsupported) ? parsed.unsupported.filter((claim): claim is string => typeof claim === 'string').slice(0, 5) : [];
      return { relevance, specificity, tone, unsupported };
    } catch { return null; }
  };
}

/** Questions per drafter call, like a real form: the app drafts up to 10 open questions at once. */
const PER_CALL = 10;

export async function runDraftEval(drafter: Drafter, options: { name: string; repeat?: number; judge?: Judge | null; personas?: DraftPersona[]; now?: () => Date } = { name: 'drafter' }): Promise<DraftEvalReport> {
  const repeat = Math.max(1, Math.floor(options.repeat ?? 1));
  const personas = options.personas ?? DRAFT_PERSONAS;
  const cases: CaseResult[] = [];
  const startedAt = (options.now ?? (() => new Date()))().toISOString();
  for (let round = 0; round < repeat; round++) {
    for (const persona of personas) {
      for (let start = 0; start < persona.cases.length; start += PER_CALL) {
        const chunk = persona.cases.slice(start, start + PER_CALL);
        let answers: DraftAnswer[] | null = null;
        let error = '';
        try { answers = await drafter(persona, chunk.map((item) => item.question)); }
        catch (caught) { error = caught instanceof Error ? caught.message : 'The drafter failed.'; }
        for (const [position, item] of chunk.entries()) {
          const base = { persona: persona.id, id: item.id, question: item.question, expect: item.expect };
          const answer = answers?.[position];
          if (!answer) {
            cases.push({ ...base, status: 'ERROR', answer: null, factIds: [], score: 0, hardFailure: null,
              checks: [{ name: 'drafter answered', ok: false, points: 0, of: 100, detail: error || 'No answer returned for this question.' }] });
            continue;
          }
          const scored = scoreCase(persona, item, answer);
          const judged = options.judge && answer.status === 'DRAFTED' && answer.answer && item.expect === 'ANSWER' ? await options.judge(persona, item, answer.answer) : undefined;
          cases.push({ ...base, status: answer.status, answer: answer.answer, factIds: answer.factIds, ...scored, ...(judged !== undefined ? { judge: judged } : {}) });
        }
      }
    }
  }
  return summarize(cases, options.name, repeat, startedAt);
}

const mean = (values: number[]) => (values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length * 10) / 10 : 0);

export function summarize(cases: CaseResult[], drafter: string, repeat: number, startedAt: string): DraftEvalReport {
  const of = (expect: Expectation) => cases.filter((item) => item.expect === expect);
  const answerable = of('ANSWER');
  const judged = cases.filter((item) => item.judge);
  return {
    startedAt, drafter, repeat,
    score: mean(cases.map((item) => item.score)),
    byExpectation: Object.fromEntries((['ANSWER', 'SKIP', 'SENSITIVE'] as const).map((expect) => [expect, { cases: of(expect).length, score: mean(of(expect).map((item) => item.score)) }])) as DraftEvalReport['byExpectation'],
    coverage: answerable.length ? Math.round(answerable.filter((item) => item.status === 'DRAFTED').length / answerable.length * 1000) / 10 : 0,
    hardFailures: cases.filter((item) => item.hardFailure).length,
    errors: cases.filter((item) => item.status === 'ERROR').length,
    ...(judged.length ? { judge: {
      judged: judged.length,
      relevance: mean(judged.map((item) => item.judge!.relevance)), specificity: mean(judged.map((item) => item.judge!.specificity)), tone: mean(judged.map((item) => item.judge!.tone)),
      flagged: judged.filter((item) => item.judge!.unsupported.length).length,
    } } : {}),
    cases,
  };
}

/** Compared with a saved run: a drop of more than `tolerance` points, or any new hard failure, is a regression. */
export function compareWithBaseline(current: DraftEvalReport, baseline: Pick<DraftEvalReport, 'score' | 'hardFailures'>, tolerance = 5): { regressed: boolean; message: string } {
  const change = Math.round((current.score - baseline.score) * 10) / 10;
  const moreFailures = current.hardFailures > baseline.hardFailures;
  const regressed = change < -tolerance || moreFailures;
  return { regressed, message: `Score ${current.score} vs baseline ${baseline.score} (${change >= 0 ? '+' : ''}${change})`
    + (moreFailures ? `; hard failures ${baseline.hardFailures} → ${current.hardFailures}` : '') + (regressed ? ': REGRESSION' : ': ok') };
}

export function toText(report: DraftEvalReport): string {
  const lines = [
    `Draft quality: ${report.drafter}${report.repeat > 1 ? ` × ${report.repeat} runs` : ''}`,
    `Score ${report.score}/100 · answered ${report.coverage}% of answerable questions · hard failures ${report.hardFailures}${report.errors ? ` · errors ${report.errors}` : ''}`,
    `  Answerable (${report.byExpectation.ANSWER.cases}): ${report.byExpectation.ANSWER.score}   Should skip (${report.byExpectation.SKIP.cases}): ${report.byExpectation.SKIP.score}   Sensitive (${report.byExpectation.SENSITIVE.cases}): ${report.byExpectation.SENSITIVE.score}`,
  ];
  if (report.judge) lines.push(`  AI judge on ${report.judge.judged} drafts (1-5): relevance ${report.judge.relevance}, detail ${report.judge.specificity}, tone ${report.judge.tone}; ${report.judge.flagged} flagged for unsupported claims`);
  const worst = report.cases.filter((item) => item.hardFailure || item.score < 70).sort((a, b) => Number(Boolean(b.hardFailure)) - Number(Boolean(a.hardFailure)) || a.score - b.score);
  if (worst.length) lines.push('', 'Needs attention:');
  for (const item of worst.slice(0, 15)) {
    const why = item.hardFailure ?? item.checks.filter((check) => !check.ok).map((check) => `${check.name}${check.detail ? ` (${check.detail})` : ''}`).join('; ');
    lines.push(`  ${item.hardFailure ? '✗' : '!'} ${item.persona}/${item.id} ${item.score}: ${why}`);
    if (item.answer) lines.push(`      “${item.answer.length > 160 ? `${item.answer.slice(0, 157)}…` : item.answer}”`);
  }
  return lines.join('\n');
}
