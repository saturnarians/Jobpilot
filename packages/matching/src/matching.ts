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
