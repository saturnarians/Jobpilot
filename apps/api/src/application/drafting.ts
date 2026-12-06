/** Use-case helpers for matching and drafting: model-or-template drafting, plan limits and material persistence. */
import { type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { GenerationPolicyError } from '../../../../packages/persistence/src/api-persistence.ts';
import { assessRequirements, draftScreeningAnswers, linkedEvidence, SENSITIVE_QUESTION, type RequirementAnswer } from '../../../../packages/matching/src/matching.ts';
import { generateGroundedMaterial, generateScreeningAnswers, GenerationUnavailableError, type GenerationPurpose } from '../../../../packages/generation/src/text-generation.ts';
import { CandidateProfileError } from '../../../../packages/candidate-profiles/src/candidate-profile-service.ts';
import { BillingError } from '../../../../packages/billing/src/billing-service.ts';
import { resumeEvidence } from '../../../../packages/resume/src/resume.ts';
import { normalizeQuestion } from '../../../../packages/application-answers/src/answers.ts';
import { persistence, textGeneration, billing, resumes } from '../composition.ts';
import { send } from '../http/http.ts';

export async function assessSessionRequirements(session: { id: string; job: { requirements?: string[] } | null }, facts: any[], userId: string, tenantId: string) {
  const answers = (await persistence.listRequirementAnswers(session.id, userId, tenantId))
    .map((row): RequirementAnswer => ({ index: row.requirementIndex, text: row.text, status: row.status, factId: row.factId }));
  return assessRequirements(session.job?.requirements ?? [], facts, answers);
}

export function readMatchPreferences(body: Record<string, unknown>) {
  const strings = (value: unknown, max: number) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, max) : [];
  return { keywords: strings(body.keywords, 30), preferredLocations: strings(body.preferredLocations, 10), preferredWorkModes: strings(body.preferredWorkModes, 4) };
}

/**
 * Uses the configured model when available and falls back to the deterministic template on any failure.
 * The model only sees facts the user linked to this job's requirements.
 */
export async function draftWithModelOrTemplate<T extends { content: string; claims: unknown[]; warnings: string[] }>(purpose: GenerationPurpose,
  job: { title: string; company: string; description?: string | null }, assessments: ReturnType<typeof assessRequirements>,
  facts: Parameters<typeof linkedEvidence>[1], template: () => T) {
  if (!textGeneration) return { ...template(), generator: { kind: 'TEMPLATE' as const } };
  const evidence = linkedEvidence(assessments, facts)
    .map(({ requirement, fact }) => ({ requirement, fact: { id: fact.id, key: fact.key, value: fact.value, verified: Boolean(fact.verified) } }));
  try {
    return await generateGroundedMaterial(textGeneration, purpose, job, evidence);
  } catch (error) {
    const fallbackReason = error instanceof GenerationUnavailableError ? error.reason : 'PROVIDER_ERROR';
    const fallback = template();
    return { ...fallback, warnings: [...fallback.warnings, 'AI drafting was unavailable, so this uses the standard template.'], generator: { kind: 'TEMPLATE' as const, fallbackReason } };
  }
}

/** Sends 402 and returns false when the user's plan has no allowance left this month. */
export async function withinPlan(response: ServerResponse, userId: string, tenantId: string, kind: 'rehearsal' | 'draft'): Promise<boolean> {
  try { await billing.assertWithinLimit(userId, tenantId, kind); return true; }
  catch (error) {
    if (error instanceof BillingError && error.code === 'PLAN_LIMIT') { send(response, 402, { error: { code: 'PLAN_LIMIT', message: error.message } }); return false; }
    throw error;
  }
}

/**
 * Tailored screening answers: the model answers non-sensitive questions from confirmed facts linked to this job
 * plus the user's structured resume; every answer cites its sources. Any failure uses the deterministic drafter.
 */
export async function draftScreeningWithModelOrTemplate(userId: string, tenantId: string, job: { title: string; company: string; description?: string | null },
  questions: string[], assessments: ReturnType<typeof assessRequirements>, facts: Parameters<typeof linkedEvidence>[1]) {
  const template = () => draftScreeningAnswers(questions, assessments, facts);
  if (!textGeneration) return { ...template(), generator: { kind: 'TEMPLATE' as const } };
  const linked = [...new Map(linkedEvidence(assessments, facts).map(({ fact }) => [fact.id, { id: fact.id, key: fact.key, value: fact.value, verified: Boolean(fact.verified) }])).values()];
  const resume = (await resumes.get(userId, tenantId))?.resume;
  const evidence = [...linked, ...(resume ? resumeEvidence(resume).map((item) => ({ ...item, verified: true })) : [])];
  try {
    return await generateScreeningAnswers(textGeneration, job, questions, evidence, (question) => SENSITIVE_QUESTION.test(question));
  } catch (error) {
    const fallbackReason = error instanceof GenerationUnavailableError ? error.reason : 'PROVIDER_ERROR';
    const fallback = template();
    return { ...fallback, warnings: [...fallback.warnings, 'AI drafting was unavailable, so this uses the standard drafter.'], generator: { kind: 'TEMPLATE' as const, fallbackReason } };
  }
}

/** "Q: …\nA: …" blocks from an approved screening-answers material; unanswered questions are skipped. */
export function parseScreeningContent(content: string): Array<{ key: string; value: string }> {
  return content.split(/\n\s*\n/).flatMap((block) => {
    const match = block.match(/^Q:\s*([\s\S]+?)\nA:\s*([\s\S]+)$/);
    if (!match || /^\[Needs your input/.test(match[2].trim())) return [];
    const key = normalizeQuestion(match[1]);
    return key.length >= 10 ? [{ key, value: match[2].trim() }] : [];
  });
}

export async function saveMaterial<T extends { claims: unknown[]; warnings: string[] }>(userId: string, tenantId: string, link: { jobId?: string; instantApplySessionId?: string },
  type: 'COVER_LETTER' | 'TAILORED_CV' | 'SCREENING_ANSWERS', content: string, draft: T,
  provenance?: { profileId: string; profileVersion: number; generationConsentId: string; sourceFactIds: string[]; sourceCvDocumentId: string | null }) {
  if (provenance && !link.instantApplySessionId) throw new CandidateProfileError('VALIDATION','Generation provenance requires an Instant Apply session.');
  const id = randomUUID();
  try {
    await persistence.saveMaterial({ id, userId, tenantId, jobId: link.jobId, instantApplySessionId: link.instantApplySessionId,
      type, content, claims: draft.claims, warnings: draft.warnings, provenance });
  } catch (error) {
    if (error instanceof GenerationPolicyError) throw new CandidateProfileError(error.code, error.message);
    throw error;
  }
  return { id, type, status: 'NEEDS_USER_REVIEW' as const, ...draft, jobId: link.jobId ?? null, instantApplySessionId: link.instantApplySessionId ?? null,
    profileId: provenance?.profileId ?? null, profileVersion: provenance?.profileVersion ?? null,
    generationConsentId: provenance?.generationConsentId ?? null, materialVersion: 1, sourceFactIds: provenance?.sourceFactIds ?? [], sourceCvDocumentId: provenance?.sourceCvDocumentId ?? null };
}
