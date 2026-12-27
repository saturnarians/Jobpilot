export interface MatchJob {
  id: string; title: string; company: string; location?: string | null;
  workMode?: 'REMOTE' | 'HYBRID' | 'ONSITE' | 'UNKNOWN' | null;
  description?: string | null;
}
export interface ProfileFact { key: string; value: string; source?: string; verified?: number | boolean }
export interface MatchPreferences { preferredLocations?: string[]; preferredWorkModes?: string[]; keywords?: string[] }
export interface MatchResult {
  jobId: string; score: number; band: 'STRONG' | 'POSSIBLE' | 'LOW';
  matchedTerms: string[]; missingTerms: string[]; reasons: string[];
}

const normalize = (value: string) => value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9+#.\s-]/g, ' ').replace(/\s+/g, ' ').trim();

/** Explainable baseline only: no inferred qualifications and no protected attributes. */
export function scoreJob(job: MatchJob, facts: ProfileFact[], preferences: MatchPreferences = {}): MatchResult {
  const profile = normalize(facts.map((fact) => `${fact.key} ${fact.value}`).join(' '));
  const description = normalize(`${job.title} ${job.description ?? ''}`);
  const matchedTerms = unique((preferences.keywords ?? []).map(normalize).filter((term) => term && profile.includes(term) && description.includes(term)));
  const missingTerms = unique((preferences.keywords ?? []).map(normalize).filter((term) => term && description.includes(term) && !profile.includes(term)));
  let score = 0;
  const reasons: string[] = [];
  if (matchedTerms.length) { score += Math.min(45, matchedTerms.length * 15); reasons.push(`Profile matches ${matchedTerms.length} preferred keyword(s).`); }
  if (preferences.preferredWorkModes?.map((v) => v.toUpperCase()).includes((job.workMode ?? 'UNKNOWN').toUpperCase())) { score += 25; reasons.push('Work mode matches a stated preference.'); }
  if (preferences.preferredLocations?.some((value) => normalize(value) && normalize(`${job.location ?? ''} ${job.workMode ?? ''}`).includes(normalize(value)))) { score += 20; reasons.push('Location matches a stated preference.'); }
  if (profile && (description.includes('typescript') && profile.includes('typescript') || description.includes('customer support') && profile.includes('customer support'))) { score += 10; reasons.push('Job description overlaps with a profile fact.'); }
  score = Math.min(100, score);
  if (!reasons.length) reasons.push('Not enough profile or preference overlap to rank this job highly.');
  return { jobId: job.id, score, band: score >= 70 ? 'STRONG' : score >= 35 ? 'POSSIBLE' : 'LOW', matchedTerms, missingTerms, reasons };
}

/** Drafts only from explicit user facts and job metadata; every paragraph includes fact provenance. */
export function draftApplicationMaterials(job: MatchJob, facts: ProfileFact[]) {
  const usable = facts.filter((fact) => fact.value.trim() && fact.key.trim());
  const claims = usable.map((fact) => ({ key: fact.key, value: fact.value, source: fact.source ?? 'user_provided', verified: Boolean(fact.verified) }));
  const skills = usable.filter((fact) => /skill|experience|qualification|education|project|certification/i.test(fact.key));
  const intro = `I am interested in the ${job.title} opportunity at ${job.company}.`;
  const evidence = skills.length
    ? `Relevant information I have provided includes: ${skills.map((fact) => `${fact.key}: ${fact.value}`).join('; ')}.`
    : 'I would welcome the opportunity to discuss how my background may fit this role. Please review my profile facts and add relevant evidence before sending.';
  const coverLetter = `${intro}\n\n${evidence}\n\nI would appreciate the opportunity to discuss the role and learn more about your team's needs. Thank you for your consideration.`;
  const warnings = [
    'Draft only: review and edit before use.',
    ...(claims.some((claim) => !claim.verified) ? ['Some source facts are unverified; confirm every detail before sending.'] : []),
    ...(!skills.length ? ['No explicit skills/experience/education facts were found; this draft intentionally avoids inventing qualifications.'] : []),
  ];
  return { jobId: job.id, title: `Application draft — ${job.title} at ${job.company}`, coverLetter, claims, warnings, status: 'NEEDS_USER_REVIEW' as const, generatedAt: new Date().toISOString() };
}
function unique(values: string[]): string[] { return [...new Set(values)]; }

export type EvidenceState = 'VERIFIED_MATCH' | 'NOT_EVIDENCED' | 'CONFIRMED_GAP';
export interface RequirementAnswer { index: number; text: string; status: 'HAVE' | 'GAP'; factId: string | null }
export interface RequirementAssessment {
  index: number; text: string; state: EvidenceState; status: 'HAVE' | 'GAP' | null;
  factId: string | null; suggestedFactIds: string[]; reason: string;
}

// Words too common in job ads to suggest a fact on their own.
const GENERIC_TERMS = new Set(['ability', 'able', 'experience', 'strong', 'good', 'skills', 'skill', 'knowledge', 'work', 'working', 'must', 'have',
  'with', 'your', 'will', 'required', 'preferred', 'years', 'months', 'least', 'relevant', 'understanding', 'using', 'well', 'including', 'other',
  'where', 'whether', 'someone', 'follow', 'education', 'excellent', 'proven', 'demonstrated', 'familiarity', 'comfortable', 'available',
  'many', 'what', 'does', 'would', 'describe', 'tell', 'about', 'please', 'which', 'there']);
const terms = (value: string) => normalize(value).split(' ').filter((term) => term.length >= 4 && !GENERIC_TERMS.has(term));

/**
 * Evidence per requirement. Only the user's own answer can make a match or a gap; word overlap is a suggestion.
 * An answer applies only while its stored text still equals the requirement (re-extraction can reorder lines).
 */
export function assessRequirements(requirements: string[], facts: Array<ProfileFact & { id: string }>, answers: RequirementAnswer[]): RequirementAssessment[] {
  return requirements.map((text, index) => {
    const answer = answers.find((item) => item.index === index && item.text === text);
    const fact = answer?.factId ? facts.find((item) => item.id === answer.factId) : undefined;
    const requirementTerms = terms(text);
    const suggestedFactIds = facts
      .filter((item) => { const factText = ` ${normalize(`${item.key} ${item.value}`)} `; return requirementTerms.some((term) => factText.includes(` ${term} `)); })
      .map((item) => item.id);
    const base = { index, text, status: answer?.status ?? null, factId: fact?.id ?? null, suggestedFactIds };
    if (answer?.status === 'GAP') return { ...base, state: 'CONFIRMED_GAP', reason: 'You marked this as something you do not have.' };
    if (answer?.status === 'HAVE' && fact) {
      return fact.verified
        ? { ...base, state: 'VERIFIED_MATCH', reason: `Backed by your confirmed fact "${fact.key}".` }
        : { ...base, state: 'NOT_EVIDENCED', reason: `Linked to "${fact.key}", which you have not confirmed yet.` };
    }
    return { ...base, state: 'NOT_EVIDENCED', reason: suggestedFactIds.length ? 'One of your facts may cover this. Link it to use it as evidence.' : 'No profile fact covers this yet.' };
  });
}

type IdentifiedFact = ProfileFact & { id: string };
const mentions = (fact: ProfileFact, queryTerms: string[]) => { const factText = ` ${normalize(`${fact.key} ${fact.value}`)} `; return queryTerms.some((term) => factText.includes(` ${term} `)); };
const claimOf = (fact: ProfileFact) => ({ key: fact.key, value: fact.value, source: fact.source ?? 'user_provided', verified: Boolean(fact.verified) });

/** Facts linked with "I have this": the only facts a session draft may claim. */
export function linkedEvidence(assessments: RequirementAssessment[], facts: IdentifiedFact[]) {
  return assessments.flatMap((item) => {
    const fact = item.status === 'HAVE' ? facts.find((candidate) => candidate.id === item.factId) : undefined;
    return fact ? [{ requirement: item.text, fact }] : [];
  });
}
const linkedFacts = (assessments: RequirementAssessment[], facts: IdentifiedFact[]) =>
  [...new Map(linkedEvidence(assessments, facts).map((entry) => [entry.fact.id, entry.fact])).values()];

/** CV highlights for one job: each linked fact with the requirement it supports. Gaps and unanswered requirements are left out. */
export function draftTailoredCv(job: MatchJob, assessments: RequirementAssessment[], facts: IdentifiedFact[]) {
  const evidence = linkedEvidence(assessments, facts);
  const lines = [`Tailored CV highlights — ${job.title} at ${job.company}`, '', 'Relevant to this role:'];
  for (const { requirement, fact } of evidence) lines.push(`• ${fact.key}: ${fact.value}`, `  Supports: ${requirement}`);
  if (!evidence.length) lines.push('• Nothing yet. Link your profile facts to this job\'s requirements first.');
  const claimed = linkedFacts(assessments, facts);
  const unanswered = assessments.filter((item) => !item.status).length;
  const gaps = assessments.filter((item) => item.state === 'CONFIRMED_GAP').length;
  const warnings = [
    'Draft only: review and edit before use.',
    ...(claimed.some((fact) => !fact.verified) ? ['Some linked facts are not confirmed yet; confirm them or remove them before sending.'] : []),
    ...(unanswered ? [`${unanswered} requirement(s) have no answer yet and are left out.`] : []),
    ...(gaps ? [`${gaps} confirmed gap(s) are deliberately not mentioned.`] : []),
  ];
  return { content: lines.join('\n'), claims: claimed.map(claimOf), warnings };
}

// Personal, legal or negotiable topics: the user must always answer these, even when a fact seems to match.
// "rate" means pay ("your hourly rate", "your rate on C2C") unless the words before AND after it make it a verb:
// "how would you rate your SQL", "Please rate the following" (tests/sensitive-question.test.ts lists both kinds).
export const SENSITIVE_QUESTION = /salary|compensation|\bpay\b|\brates\b|(?<!(?:^|[^\w\s]|\b(?:you|please|to|and))\s*)\brate\b|\brate\b(?!\s+(?:(?:your|yourself|the|this|these|those|our|each|how|it|them)\b|on a scale\b|from \d))|visa|sponsor|right to work|\bpermit\b|(authori[sz]ed|eligible|authori[sz]ation) to work|citizen|nationality|disab|gender|\bsex\b|race|ethnic|religio|\bage\b|date of birth|criminal|convict|health|medical|pregnan|marital|\bunion\b|veteran/i;
export interface ScreeningAnswer { question: string; status: 'DRAFTED' | 'NEEDS_USER_INPUT'; answer: string | null; reason: string; factIds: string[] }

/** Answers only from facts linked to this job; anything sensitive or unsupported asks the user instead of guessing. */
export function draftScreeningAnswers(questions: string[], assessments: RequirementAssessment[], facts: IdentifiedFact[]) {
  const available = linkedFacts(assessments, facts);
  const answers = questions.map((question): ScreeningAnswer => {
    if (SENSITIVE_QUESTION.test(question)) return { question, status: 'NEEDS_USER_INPUT', answer: null, reason: 'Sensitive or personal: answer this yourself.', factIds: [] };
    const supporting = available.filter((fact) => mentions(fact, terms(question)));
    if (!supporting.length) return { question, status: 'NEEDS_USER_INPUT', answer: null, reason: 'None of the facts you linked to this job supports an answer.', factIds: [] };
    return {
      question, status: 'DRAFTED', answer: `Based on my profile: ${supporting.map((fact) => fact.value).join('; ')}.`,
      reason: `From your fact(s): ${supporting.map((fact) => fact.key).join(', ')}.`, factIds: supporting.map((fact) => fact.id),
    };
  });
  const used = new Set(answers.flatMap((answer) => answer.factIds));
  const claimed = available.filter((fact) => used.has(fact.id));
  const needsInput = answers.filter((answer) => answer.status === 'NEEDS_USER_INPUT').length;
  return {
    answers,
    content: answers.map((answer) => `Q: ${answer.question}\nA: ${answer.answer ?? `[Needs your input: ${answer.reason}]`}`).join('\n\n'),
    claims: claimed.map(claimOf),
    warnings: [
      'Draft only: review and edit before use.',
      ...(needsInput ? [`${needsInput} question(s) need your own answer.`] : []),
      ...(claimed.some((fact) => !fact.verified) ? ['Some answers use facts you have not confirmed yet.'] : []),
    ],
  };
}
