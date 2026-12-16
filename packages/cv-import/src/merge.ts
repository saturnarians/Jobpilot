/**
 * How a parsed CV goes into the user's resume (docs/features/cv-import.md). The CV fills the resume; it never silently
 * overwrites what the user already has. Each section gets one choice, shown on the review screen:
 *
 * - basics:  keep | fill (only empty fields; the default) | replace (the CV wins where it has a value)
 * - lists:   keep | add (only entries the resume does not have yet; the default) | replace (the CV's list)
 *
 * "Already have" is decided by a simple identity per section (company + title, school + degree, project name, …),
 * compared without case, spaces or punctuation. Skills merge by group: new keywords join the group of the same name.
 */
import type { Resume } from '../../resume/src/resume.ts';

export const LIST_SECTIONS = ['work', 'education', 'skills', 'projects', 'certificates', 'languages'] as const;
export type ListSection = (typeof LIST_SECTIONS)[number];
export type BasicsMode = 'keep' | 'fill' | 'replace';
export type ListMode = 'keep' | 'add' | 'replace';
export type ImportChoices = { basics: BasicsMode } & Record<ListSection, ListMode>;

const MAX_ITEMS = 40;
const norm = (value: string | undefined) => (value ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

type Item = Record<string, unknown>;
const IDENTITY: Record<ListSection, (item: Item) => string> = {
  work: (job) => `${norm(job.name as string)}|${norm(job.position as string)}`,
  education: (school) => `${norm(school.institution as string)}|${norm(school.studyType as string)}`,
  skills: (group) => norm(group.name as string),
  projects: (project) => norm(project.name as string),
  certificates: (cert) => norm(cert.name as string),
  languages: (language) => norm(language.language as string),
};

export const SECTION_LABELS: Record<'basics' | ListSection, string> = {
  basics: 'Name and contact details', work: 'Work history', education: 'Education', skills: 'Skills',
  projects: 'Projects', certificates: 'Certificates', languages: 'Languages',
};

const BASIC_FIELDS = ['name', 'label', 'email', 'phone', 'url', 'summary'] as const;

/** Sensible defaults: fill empty details, add new entries; a section the CV has nothing for is kept. */
export function defaultChoices(current: Resume | null, proposed: Resume): ImportChoices {
  const choices = { basics: proposed.basics ? 'fill' : 'keep' } as ImportChoices;
  for (const key of LIST_SECTIONS) choices[key] = (proposed[key]?.length ?? 0) === 0 ? 'keep' : (current?.[key]?.length ?? 0) === 0 ? 'replace' : 'add';
  return choices;
}

/** Reads choices from a request body; anything missing or unknown becomes "keep". */
export function readChoices(input: unknown): ImportChoices {
  const raw = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const choices = { basics: (['fill', 'replace'] as const).find((mode) => mode === raw.basics) ?? 'keep' } as ImportChoices;
  for (const key of LIST_SECTIONS) choices[key] = (['add', 'replace'] as const).find((mode) => mode === raw[key]) ?? 'keep';
  return choices;
}

export function mergeResume(current: Resume | null, proposed: Resume, choices: ImportChoices): Resume {
  const merged: Resume = structuredClone(current ?? {});
  if (choices.basics !== 'keep' && proposed.basics) merged.basics = mergeBasics(merged.basics ?? {}, proposed.basics, choices.basics);
  for (const key of LIST_SECTIONS) {
    const incoming = (proposed[key] ?? []) as Item[];
    const mode = choices[key];
    if (mode === 'keep' || !incoming.length) continue;
    if (mode === 'replace') { (merged as Record<string, unknown>)[key] = structuredClone(incoming).slice(0, MAX_ITEMS); continue; }
    const existing = ((merged[key] ?? []) as Item[]);
    const byIdentity = new Map(existing.map((item) => [IDENTITY[key](item), item]));
    for (const item of incoming) {
      const id = IDENTITY[key](item);
      const match = byIdentity.get(id);
      if (match && key === 'skills') {
        const keywords = [...((match.keywords as string[] | undefined) ?? [])];
        for (const word of (item.keywords as string[] | undefined) ?? []) if (!keywords.some((have) => norm(have) === norm(word))) keywords.push(word);
        match.keywords = keywords.slice(0, 50);
      } else if (!match && existing.length < MAX_ITEMS) {
        const copy = structuredClone(item);
        existing.push(copy);
        byIdentity.set(id, copy);
      }
    }
    (merged as Record<string, unknown>)[key] = existing;
  }
  return merged;
}

function mergeBasics(current: NonNullable<Resume['basics']>, incoming: NonNullable<Resume['basics']>, mode: 'fill' | 'replace'): NonNullable<Resume['basics']> {
  const out: NonNullable<Resume['basics']> = { ...current };
  const pick = <T>(have: T | undefined, cv: T | undefined) => mode === 'fill' ? (have ?? cv) : (cv ?? have);
  for (const field of BASIC_FIELDS) {
    const value = pick(current[field], incoming[field]);
    if (value !== undefined) out[field] = value;
  }
  if (incoming.location) {
    const location = { ...(current.location ?? {}) };
    for (const [field, value] of Object.entries(incoming.location) as Array<[keyof typeof location, string]>) {
      const chosen = pick(location[field], value);
      if (chosen !== undefined) location[field] = chosen;
    }
    out.location = location;
  }
  if (incoming.profiles?.length) {
    const profiles = [...(current.profiles ?? [])];
    for (const profile of incoming.profiles) {
      const index = profiles.findIndex((have) => norm(have.network) === norm(profile.network));
      if (index < 0) profiles.push(profile);
      else if (mode === 'replace') profiles[index] = profile;
    }
    out.profiles = profiles;
  }
  return out;
}

export interface SectionSummary {
  key: 'basics' | ListSection;
  label: string;
  /** Entries (or filled details) found in the CV. */
  found: number;
  /** Entries already in the resume. */
  current: number;
  /** CV entries the resume does not have yet (for skills: new keywords). */
  added: number;
  /** Short lines for the review screen, e.g. "Software Engineer at Paystack (2022-01 to present)". */
  preview: string[];
  /** basics only: fields the CV would change if the user picks "replace". */
  differences?: Array<{ field: string; current: string; cv: string }>;
}

export function compareSections(current: Resume | null, proposed: Resume): SectionSummary[] {
  const summaries: SectionSummary[] = [];
  const basics = proposed.basics ?? {};
  const have = current?.basics ?? {};
  const shown = (value: unknown) => typeof value === 'string' ? value : '';
  const basicFields: Array<[string, string, string]> = [
    ...BASIC_FIELDS.map((field) => [field, shown(have[field]), shown(basics[field])] as [string, string, string]),
    ['location', [have.location?.city, have.location?.region, have.location?.countryCode].filter(Boolean).join(', '), [basics.location?.city, basics.location?.region, basics.location?.countryCode].filter(Boolean).join(', ')],
    ...(basics.profiles ?? []).map((profile) => [profile.network ?? 'link', shown(have.profiles?.find((item) => norm(item.network) === norm(profile.network))?.url), shown(profile.url)] as [string, string, string]),
  ];
  const found = basicFields.filter(([, , cv]) => cv);
  summaries.push({
    key: 'basics', label: SECTION_LABELS.basics, found: found.length, current: basicFields.filter(([, mine]) => mine).length,
    added: found.filter(([, mine]) => !mine).length,
    preview: found.map(([field, , cv]) => `${field}: ${cv.length > 90 ? `${cv.slice(0, 89)}…` : cv}`),
    differences: found.filter(([, mine, cv]) => mine && norm(mine) !== norm(cv)).map(([field, mine, cv]) => ({ field, current: mine, cv })),
  });
  for (const key of LIST_SECTIONS) {
    const incoming = (proposed[key] ?? []) as Item[];
    const existing = (current?.[key] ?? []) as Item[];
    const ids = new Map(existing.map((item) => [IDENTITY[key](item), item]));
    let added = 0;
    for (const item of incoming) {
      const match = ids.get(IDENTITY[key](item));
      if (!match) added += key === 'skills' ? ((item.keywords as string[] | undefined) ?? []).length : 1;
      else if (key === 'skills') {
        const words = new Set(((match.keywords as string[] | undefined) ?? []).map(norm));
        added += ((item.keywords as string[] | undefined) ?? []).filter((word) => !words.has(norm(word))).length;
      }
    }
    summaries.push({ key, label: SECTION_LABELS[key], found: incoming.length, current: existing.length, added, preview: incoming.slice(0, 8).map((item) => describe(key, item)) });
  }
  return summaries;
}

function describe(key: ListSection, item: Item): string {
  const s = (value: unknown) => typeof value === 'string' ? value : undefined;
  const when = (start?: unknown, end?: unknown) => {
    const from = s(start); const to = s(end);
    return from || to ? ` (${[from, to ?? (from ? 'present' : undefined)].filter(Boolean).join(' to ')})` : '';
  };
  switch (key) {
    case 'work': return `${[s(item.position), s(item.name)].filter(Boolean).join(' at ')}${when(item.startDate, item.endDate)}${(item.highlights as string[] | undefined)?.length ? `, ${(item.highlights as string[]).length} points` : ''}`;
    case 'education': return `${[s(item.studyType), s(item.area)].filter(Boolean).join(' ')}${s(item.institution) ? `${s(item.studyType) || s(item.area) ? ', ' : ''}${s(item.institution)}` : ''}${when(item.startDate, item.endDate)}`;
    case 'skills': return `${s(item.name) ?? 'Skills'}: ${((item.keywords as string[] | undefined) ?? []).join(', ')}`;
    case 'projects': return `${s(item.name)}${(item.keywords as string[] | undefined)?.length ? ` (${(item.keywords as string[]).join(', ')})` : ''}`;
    case 'certificates': return [s(item.name), s(item.issuer), s(item.date)].filter(Boolean).join(', ');
    case 'languages': return [s(item.language), s(item.fluency)].filter(Boolean).join(': ');
  }
}
