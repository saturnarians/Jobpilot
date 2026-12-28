/**
 * Job relevancy (docs/features/cv-check.md): how well a resume matches one posting, out of 100.
 *
 *   80%  the skills the posting asks for that the resume shows. Required skills count 3 times, preferred ones once,
 *        others in the text 1.5 times. Required or preferred comes from the posting's own headings and wording
 *        ("Requirements", "Must have" / "Nice to have", "Bonus", "… is a plus").
 *   20%  how close the resume's titles are to the job title (the same title groups as matching).
 *
 * Other spellings count (k8s = Kubernetes, Postgres = PostgreSQL). Only skills in SKILLS are counted, so generic
 * posting words never lower the score. A missing skill is a suggestion to add it *if you have it*, never an edit.
 */
import { TERM_GROUPS, titleSimilarity } from '../../matching/src/roles.ts';
import type { Resume } from '../../resume/src/resume.ts';
import { resumeText } from './check.ts';
import { PREFERRED_HEADING, REQUIRED_HEADING, SKILLS } from './vocabulary.ts';

export type Need = 'REQUIRED' | 'PREFERRED' | 'MENTIONED';
export interface SkillMatch { skill: string; need: Need; matched: boolean; /** Where the resume shows it. */ where: Array<'skills' | 'experience' | 'summary'> }
export interface Relevancy {
  score: number;
  /** Null when the posting names none of the known skills: the score is then the title match alone. */
  keywords: number | null;
  title: { job: string; closest: string | null; similarity: number };
  skills: SkillMatch[];
  missing: { required: string[]; preferred: string[] };
}
export interface RelevancyJob { title: string; description?: string | null; requirements?: string[] | null }

const WEIGHT: Record<Need, number> = { REQUIRED: 3, PREFERRED: 1, MENTIONED: 1.5 };
const RANK: Record<Need, number> = { REQUIRED: 3, PREFERRED: 2, MENTIONED: 1 };

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * Whole words only: "java" is not in "javascript", "ui" not in "build", "js" not in "node.js". Spaces match hyphens
 * ("front-end"), and a plural counts ("payments" for "payment").
 */
const pattern = (skill: string) => new RegExp(`(?<![a-z0-9+#.])${escape(skill).replace(/ /g, '[\\s-]+')}${/[a-z]$/.test(skill) ? '(?:e?s)?' : ''}(?![a-z0-9+#])`, 'i');
/** Spellings too common as plain words to count: "go live", "let's go". */
const AMBIGUOUS = new Set(['go']);
const variants = (skill: string) => (TERM_GROUPS.find((group) => group.includes(skill)) ?? [skill]).filter((variant) => !AMBIGUOUS.has(variant));
const mentions = (text: string, skill: string) => variants(skill).some((variant) => (variant.length >= 2 ? pattern(variant).test(text) : false));

/** Each line of the posting with what it asks for: under a "Nice to have" heading, or saying "a plus", it is preferred. */
function postingLines(job: RelevancyJob): Array<{ text: string; need: Need }> {
  const lines: Array<{ text: string; need: Need }> = [];
  let section: Need = 'MENTIONED';
  for (const raw of (job.description ?? '').split(/\r?\n|(?<=[.!?:])\s+(?=[A-Z•·*-])|\s*[•·▪●]\s*/)) {
    const text = raw.replace(/^[\s*\-–—]+/, '').trim();
    if (!text) continue;
    // A heading ends with ":", or is a few words naming no skill ("Nice to have"); "GraphQL is a plus" is a line.
    const heading = /:$/.test(text) ? text.split(/\s+/).length <= 8 : text.split(/\s+/).length <= 4 && !SKILLS.some((skill) => mentions(text, skill));
    if (heading && PREFERRED_HEADING.test(text)) { section = 'PREFERRED'; continue; }
    if (heading && REQUIRED_HEADING.test(text) && !/\b(responsibilit|what you('ll| will) do|benefits|perks|about us)\b/i.test(text)) { section = 'REQUIRED'; continue; }
    if (heading && /\b(responsibilit|what you('ll| will) do|benefits|perks|about us|the role|who we are)\b/i.test(text)) { section = 'MENTIONED'; continue; }
    lines.push({ text, need: PREFERRED_HEADING.test(text) ? 'PREFERRED' : section });
  }
  // Requirements the page listed on their own are required unless they say otherwise.
  for (const text of job.requirements ?? []) lines.push({ text, need: PREFERRED_HEADING.test(text) ? 'PREFERRED' : 'REQUIRED' });
  return lines;
}

export function jobRelevancy(resume: Resume, job: RelevancyJob): Relevancy {
  // What the posting asks for: each skill at the strongest need it is mentioned with.
  const asked = new Map<string, Need>();
  for (const line of postingLines(job)) {
    for (const skill of SKILLS) {
      if (!mentions(line.text, skill)) continue;
      const before = asked.get(skill);
      if (!before || RANK[line.need] > RANK[before]) asked.set(skill, line.need);
    }
  }
  for (const skill of SKILLS) if (!asked.has(skill) && mentions(job.title, skill)) asked.set(skill, 'REQUIRED');
  // Drop a skill that is part of a longer one asked for ("react" inside "react native" counts once).
  for (const skill of [...asked.keys()]) if ([...asked.keys()].some((other) => other !== skill && other.includes(skill) && pattern(skill).test(other))) asked.delete(skill);

  const parts = {
    skills: (resume.skills ?? []).flatMap((group) => [group.name ?? '', ...(group.keywords ?? [])]).join('\n'),
    experience: [...(resume.work ?? []).flatMap((entry) => [entry.position, entry.summary, ...(entry.highlights ?? [])]),
      ...(resume.projects ?? []).flatMap((entry) => [entry.name, entry.summary, ...(entry.highlights ?? []), ...(entry.keywords ?? [])])].filter(Boolean).join('\n'),
    summary: `${resume.basics?.label ?? ''}\n${resume.basics?.summary ?? ''}`,
  };
  const all = resumeText(resume);
  // A word too ambiguous in a sentence ("go live") is clear as an entry of its own in a skills list ("Go").
  const listed = new Set(parts.skills.toLowerCase().split('\n').map((entry) => entry.trim()));
  const inSkillsList = (skill: string) => (TERM_GROUPS.find((group) => group.includes(skill)) ?? []).some((variant) => listed.has(variant));
  const skills: SkillMatch[] = [...asked.entries()]
    .map(([skill, need]) => ({ skill, need, matched: mentions(all, skill) || inSkillsList(skill),
      where: (Object.keys(parts) as Array<keyof typeof parts>).filter((part) => mentions(parts[part], skill) || (part === 'skills' && inSkillsList(skill))) }))
    .sort((a, b) => RANK[b.need] - RANK[a.need] || Number(a.matched) - Number(b.matched) || a.skill.localeCompare(b.skill));

  const total = skills.reduce((sum, item) => sum + WEIGHT[item.need], 0);
  const got = skills.filter((item) => item.matched).reduce((sum, item) => sum + WEIGHT[item.need], 0);
  const keywords = total ? got / total : null;
  const titles = [resume.basics?.label, ...(resume.work ?? []).map((entry) => entry.position)].filter((title): title is string => Boolean(title?.trim()));
  let closest: string | null = null, similarity = 0;
  for (const title of titles) { const value = titleSimilarity(title, job.title); if (value > similarity) { similarity = value; closest = title; } }
  const score = Math.round(100 * (keywords === null ? similarity : 0.8 * keywords + 0.2 * similarity));
  return {
    score, keywords: keywords === null ? null : Math.round(keywords * 100), title: { job: job.title, closest, similarity: Math.round(similarity * 100) / 100 }, skills,
    missing: { required: skills.filter((item) => !item.matched && item.need === 'REQUIRED').map((item) => item.skill),
      preferred: skills.filter((item) => !item.matched && item.need === 'PREFERRED').map((item) => item.skill) },
  };
}
