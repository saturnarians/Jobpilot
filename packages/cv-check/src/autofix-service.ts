/**
 * AutoFix for one user (docs/features/cv-check.md#autofix): propose a fix for one point or the summary, then apply it
 * only when the user accepts. The AI is used when the user allows AI drafting and a model is set up; otherwise, and
 * whenever the model's proposal would add anything, the rules-only fix is proposed instead.
 */
import type { CandidateProfileService } from '../../candidate-profiles/src/candidate-profile-service.ts';
import { aiFor, type GeneratorConfig } from '../../generation/src/text-generation.ts';
import { ResumeConflictError, type ResumeService } from '../../resume/src/resume-service.ts';
import { aiFix, rulesFix, targetAt, withText } from './autofix.ts';
import { checkCv, type Issue } from './check.ts';

export class AutoFixError extends Error {
  readonly code: 'NO_RESUME' | 'NOT_FIXABLE' | 'VALIDATION' | 'CONFLICT';
  constructor(code: AutoFixError['code'], message: string) { super(message); this.code = code; this.name = 'AutoFixError'; }
}

export interface Proposal {
  path: string;
  kind: 'POINT' | 'SUMMARY';
  original: string;
  proposed: string;
  method: 'AI' | 'RULES';
  /** Why the rules were used: AI off, no model, out of AI calls, or the model's proposal added something. */
  note: string | null;
  /** The CV check's issues for this text, before and after the fix. */
  before: Issue[];
  after: Issue[];
  version: number;
}

export interface AutoFixDeps {
  resumes: Pick<ResumeService, 'get' | 'put'>;
  candidateProfiles: Pick<CandidateProfileService, 'getGenerationPreference'>;
  generation: GeneratorConfig | null;
  now?: () => Date;
}

const CHANGED = 'Your resume changed since this fix was proposed. Check it again.';
const MAX_ANSWER = 200;
const MAX_TEXT = 1_000;

export class AutoFixService {
  readonly #deps: AutoFixDeps;
  constructor(deps: AutoFixDeps) { this.#deps = deps; }

  #now() { return (this.#deps.now ?? (() => new Date()))(); }

  async propose(userId: string, tenantId: string, input: { path?: unknown; answer?: unknown }): Promise<Proposal> {
    const stored = await this.#deps.resumes.get(userId, tenantId);
    if (!stored) throw new AutoFixError('NO_RESUME', 'Add your resume first.');
    const path = typeof input.path === 'string' ? input.path : '';
    const target = targetAt(stored.resume, path);
    if (!target) throw new AutoFixError('NOT_FIXABLE', 'AutoFix rewrites a job or project point, or your summary.');
    if (input.answer !== undefined && typeof input.answer !== 'string') throw new AutoFixError('VALIDATION', 'The extra detail must be text.');
    const answer = (input.answer as string | undefined)?.trim() ?? '';
    if (answer.length > MAX_ANSWER) throw new AutoFixError('VALIDATION', `Keep the extra detail under ${MAX_ANSWER} characters.`);
    if (target.kind === 'SUMMARY' && !target.text.trim() && !answer) throw new AutoFixError('VALIDATION', 'Write a line about yourself first, or type what to say: AutoFix only uses what your CV and you say.');

    const issuesFor = (resume: typeof stored.resume) => checkCv(resume, this.#now()).checks.flatMap((check) => check.issues).filter((issue) => issue.path === path);
    const before = issuesFor(stored.resume);
    let proposed = target.kind === 'SUMMARY' ? (target.text.trim() ? rulesFix(target.text, answer) : answer) : rulesFix(target.text, answer);
    let method: Proposal['method'] = 'RULES';
    let note: string | null = null;
    const allowed = (await this.#deps.candidateProfiles.getGenerationPreference(userId, tenantId)).enabled;
    const config = allowed ? await aiFor(this.#deps.generation, userId) : null;
    if (!allowed) note = 'AI drafting is off in your settings, so this is the rules-only fix.';
    else if (!config) note = 'No AI model is set up, so this is the rules-only fix.';
    else {
      try {
        const ai = await aiFix(config, target, { problems: before.map((issue) => issue.fix), answer, resume: stored.resume, userId });
        if (ai) { proposed = ai.text; method = 'AI'; }
        else note = 'The AI rewrite added something your CV does not say, so it was dropped. This is the rules-only fix.';
      } catch (error) {
        note = `${error instanceof Error && /limit|budget|calls/i.test(error.message) ? 'Out of AI calls for today' : 'The AI did not answer'}, so this is the rules-only fix.`;
      }
    }
    return { path, kind: target.kind, original: target.text, proposed, method, note, before, after: issuesFor(withText(stored.resume, path, proposed)), version: stored.version };
  }

  /**
   * Saves the text the user accepted (a proposal, perhaps edited by them) at `path`, only if that text is still what
   * the proposal started from and the resume is still the version they saw.
   */
  async apply(userId: string, tenantId: string, input: { path?: unknown; original?: unknown; text?: unknown; version?: unknown }) {
    const stored = await this.#deps.resumes.get(userId, tenantId);
    if (!stored) throw new AutoFixError('NO_RESUME', 'Add your resume first.');
    const path = typeof input.path === 'string' ? input.path : '';
    const target = targetAt(stored.resume, path);
    if (!target) throw new AutoFixError('NOT_FIXABLE', 'AutoFix rewrites a job or project point, or your summary.');
    const text = typeof input.text === 'string' ? input.text.replace(/\s+/g, ' ').trim() : '';
    if (!text || text.length > MAX_TEXT) throw new AutoFixError('VALIDATION', `The new text must be 1 to ${MAX_TEXT} characters.`);
    if (input.version !== stored.version || input.original !== target.text) {
      throw new AutoFixError('CONFLICT', CHANGED);
    }
    const saved = await this.#deps.resumes.put(userId, tenantId, withText(stored.resume, path, text), stored.version)
      .catch((error: unknown) => { throw error instanceof ResumeConflictError ? new AutoFixError('CONFLICT', CHANGED) : error; });
    return { version: saved.version, check: checkCv(saved.resume, this.#now()) };
  }
}
