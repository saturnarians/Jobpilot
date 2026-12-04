/**
 * Structured resume in the open JSON Resume format (https://jsonresume.org/schema, v1.x, MIT).
 * JobPilot keeps the subset an application form or a tailored answer needs: basics, work, education,
 * skills, projects, certificates and languages. Unknown keys are dropped; every string is bounded.
 *
 * The resume is what the backend stores about the person. It never contains external logins.
 */

export interface ResumeProfileLink { network?: string; username?: string; url?: string }
export interface Resume {
  basics?: {
    name?: string; label?: string; email?: string; phone?: string; url?: string; summary?: string;
    location?: { address?: string; postalCode?: string; city?: string; countryCode?: string; region?: string };
    profiles?: ResumeProfileLink[];
  };
  work?: Array<{ name?: string; position?: string; location?: string; url?: string; startDate?: string; endDate?: string; summary?: string; highlights?: string[] }>;
  education?: Array<{ institution?: string; area?: string; studyType?: string; startDate?: string; endDate?: string; score?: string; courses?: string[] }>;
  skills?: Array<{ name?: string; level?: string; keywords?: string[] }>;
  projects?: Array<{ name?: string; summary?: string; url?: string; startDate?: string; endDate?: string; highlights?: string[]; keywords?: string[] }>;
  certificates?: Array<{ name?: string; issuer?: string; date?: string; url?: string }>;
  languages?: Array<{ language?: string; fluency?: string }>;
}

export class ResumeValidationError extends Error {
  constructor(message: string) { super(message); this.name = 'ResumeValidationError'; }
}

const LIMITS = { short: 200, medium: 1000, long: 4000, list: 50, items: 40 };
const DATE = /^\d{4}(-\d{2}(-\d{2})?)?$/; // JSON Resume uses ISO 8601: YYYY, YYYY-MM or YYYY-MM-DD

function text(value: unknown, max: number, path: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new ResumeValidationError(`${path} must be text.`);
  const trimmed = value.replace(/\s+/g, ' ').trim();
  if (trimmed.length > max) throw new ResumeValidationError(`${path} is longer than ${max} characters.`);
  return trimmed || undefined;
}
function date(value: unknown, path: string): string | undefined {
  const parsed = text(value, 10, path);
  if (parsed && !DATE.test(parsed)) throw new ResumeValidationError(`${path} must be YYYY, YYYY-MM or YYYY-MM-DD.`);
  return parsed;
}
function url(value: unknown, path: string): string | undefined {
  const parsed = text(value, LIMITS.medium, path);
  if (!parsed) return undefined;
  try { const link = new URL(parsed); if (link.protocol === 'https:' || link.protocol === 'http:') return link.toString(); } catch { /* fall through */ }
  throw new ResumeValidationError(`${path} must be an http(s) link.`);
}
function strings(value: unknown, max: number, path: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new ResumeValidationError(`${path} must be a list.`);
  if (value.length > LIMITS.list) throw new ResumeValidationError(`${path} has more than ${LIMITS.list} entries.`);
  const out = value.map((item, index) => text(item, max, `${path}[${index}]`)).filter((item): item is string => Boolean(item));
  return out.length ? out : undefined;
}
function list<T>(value: unknown, path: string, map: (item: Record<string, unknown>, at: string) => T): T[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new ResumeValidationError(`${path} must be a list.`);
  if (value.length > LIMITS.items) throw new ResumeValidationError(`${path} has more than ${LIMITS.items} entries.`);
  const out = value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ResumeValidationError(`${path}[${index}] must be an object.`);
    return map(item as Record<string, unknown>, `${path}[${index}]`);
  }).map(compact).filter((item) => Object.keys(item as object).length > 0) as T[];
  return out.length ? out : undefined;
}
function compact<T>(value: T): T {
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined)) as T;
}

/** Validates and normalizes a JSON Resume document. Throws ResumeValidationError with the failing path. */
export function parseResume(input: unknown): Resume {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ResumeValidationError('The resume must be a JSON object.');
  const raw = input as Record<string, unknown>;
  if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > 200_000) throw new ResumeValidationError('The resume is larger than 200 KB.');
  const basicsRaw = raw.basics && typeof raw.basics === 'object' ? raw.basics as Record<string, unknown> : {};
  const locationRaw = basicsRaw.location && typeof basicsRaw.location === 'object' ? basicsRaw.location as Record<string, unknown> : {};
  const email = text(basicsRaw.email, LIMITS.short, 'basics.email');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ResumeValidationError('basics.email is not an email address.');
  const basics = compact({
    name: text(basicsRaw.name, LIMITS.short, 'basics.name'), label: text(basicsRaw.label, LIMITS.short, 'basics.label'), email,
    phone: text(basicsRaw.phone, 40, 'basics.phone'), url: url(basicsRaw.url, 'basics.url'), summary: text(basicsRaw.summary, LIMITS.long, 'basics.summary'),
    location: (() => {
      const location = compact({ address: text(locationRaw.address, LIMITS.short, 'basics.location.address'), postalCode: text(locationRaw.postalCode, 20, 'basics.location.postalCode'),
        city: text(locationRaw.city, LIMITS.short, 'basics.location.city'), countryCode: text(locationRaw.countryCode, 2, 'basics.location.countryCode')?.toUpperCase(),
        region: text(locationRaw.region, LIMITS.short, 'basics.location.region') });
      return Object.keys(location).length ? location : undefined;
    })(),
    profiles: list(basicsRaw.profiles, 'basics.profiles', (item, at) => ({ network: text(item.network, 60, `${at}.network`), username: text(item.username, 100, `${at}.username`), url: url(item.url, `${at}.url`) })),
  });
  const resume: Resume = compact({
    basics: Object.keys(basics).length ? basics : undefined,
    work: list(raw.work, 'work', (item, at) => ({ name: text(item.name, LIMITS.short, `${at}.name`), position: text(item.position, LIMITS.short, `${at}.position`),
      location: text(item.location, LIMITS.short, `${at}.location`), url: url(item.url, `${at}.url`), startDate: date(item.startDate, `${at}.startDate`),
      endDate: date(item.endDate, `${at}.endDate`), summary: text(item.summary, LIMITS.long, `${at}.summary`), highlights: strings(item.highlights, LIMITS.medium, `${at}.highlights`) })),
    education: list(raw.education, 'education', (item, at) => ({ institution: text(item.institution, LIMITS.short, `${at}.institution`), area: text(item.area, LIMITS.short, `${at}.area`),
      studyType: text(item.studyType, LIMITS.short, `${at}.studyType`), startDate: date(item.startDate, `${at}.startDate`), endDate: date(item.endDate, `${at}.endDate`),
      score: text(item.score, 40, `${at}.score`), courses: strings(item.courses, LIMITS.short, `${at}.courses`) })),
    skills: list(raw.skills, 'skills', (item, at) => ({ name: text(item.name, LIMITS.short, `${at}.name`), level: text(item.level, 60, `${at}.level`), keywords: strings(item.keywords, 80, `${at}.keywords`) })),
    projects: list(raw.projects, 'projects', (item, at) => ({ name: text(item.name, LIMITS.short, `${at}.name`), summary: text(item.summary ?? item.description, LIMITS.long, `${at}.summary`),
      url: url(item.url, `${at}.url`), startDate: date(item.startDate, `${at}.startDate`), endDate: date(item.endDate, `${at}.endDate`),
      highlights: strings(item.highlights, LIMITS.medium, `${at}.highlights`), keywords: strings(item.keywords, 80, `${at}.keywords`) })),
    certificates: list(raw.certificates, 'certificates', (item, at) => ({ name: text(item.name, LIMITS.short, `${at}.name`), issuer: text(item.issuer, LIMITS.short, `${at}.issuer`),
      date: date(item.date, `${at}.date`), url: url(item.url, `${at}.url`) })),
    languages: list(raw.languages, 'languages', (item, at) => ({ language: text(item.language, 60, `${at}.language`), fluency: text(item.fluency, 60, `${at}.fluency`) })),
  });
  return resume;
}

/** Form-fill keys, using the same key words the extension and the server planner match on. */
export function resumeFillFields(resume: Resume): Array<{ key: string; value: string }> {
  const fields: Array<{ key: string; value: string }> = [];
  const add = (key: string, value: string | undefined) => { if (value) fields.push({ key, value }); };
  const basics = resume.basics ?? {};
  const [first, ...rest] = (basics.name ?? '').split(' ').filter(Boolean);
  add('full name', basics.name);
  add('first name', first);
  add('last name', rest.length ? rest[rest.length - 1] : undefined);
  add('email', basics.email);
  add('phone', basics.phone);
  add('city', basics.location?.city);
  add('location', [basics.location?.city, basics.location?.region, basics.location?.countryCode].filter(Boolean).join(', ') || undefined);
  add('website', basics.url);
  for (const profile of basics.profiles ?? []) {
    const network = (profile.network ?? '').toLowerCase();
    if (network.includes('linkedin')) add('linkedin', profile.url);
    else if (network.includes('github')) add('github', profile.url);
    else if (network.includes('portfolio')) add('portfolio', profile.url);
  }
  const current = resume.work?.find((job) => !job.endDate) ?? resume.work?.[0];
  add('current company', current?.name);
  add('current title', current?.position);
  return fields;
}

export interface ResumeEvidence { id: string; key: string; value: string }

/**
 * One evidence item per statement, with a stable path id (`resume:work.0.highlights.1`), so a generated
 * answer can cite exactly which line of the resume supports it.
 */
export function resumeEvidence(resume: Resume): ResumeEvidence[] {
  const out: ResumeEvidence[] = [];
  const add = (id: string, key: string, value: string | undefined) => { if (value) out.push({ id: `resume:${id}`, key, value }); };
  add('basics.label', 'headline', resume.basics?.label);
  add('basics.summary', 'summary', resume.basics?.summary);
  resume.work?.forEach((job, index) => {
    const role = [job.position, job.name].filter(Boolean).join(' at ');
    add(`work.${index}`, 'work', [role, [job.startDate, job.endDate ?? 'present'].filter(Boolean).join(' to ')].filter(Boolean).join(', '));
    add(`work.${index}.summary`, `work at ${job.name ?? 'employer'}`, job.summary);
    job.highlights?.forEach((line, item) => add(`work.${index}.highlights.${item}`, `work at ${job.name ?? 'employer'}`, line));
  });
  resume.education?.forEach((school, index) => add(`education.${index}`, 'education', [school.studyType, school.area, school.institution, school.endDate].filter(Boolean).join(', ')));
  resume.skills?.forEach((skill, index) => add(`skills.${index}`, 'skill', [skill.name, skill.level, skill.keywords?.join(', ')].filter(Boolean).join(': ')));
  resume.projects?.forEach((project, index) => {
    add(`projects.${index}`, 'project', [project.name, project.summary].filter(Boolean).join(': '));
    project.highlights?.forEach((line, item) => add(`projects.${index}.highlights.${item}`, `project ${project.name ?? ''}`.trim(), line));
  });
  resume.certificates?.forEach((cert, index) => add(`certificates.${index}`, 'certification', [cert.name, cert.issuer, cert.date].filter(Boolean).join(', ')));
  resume.languages?.forEach((language, index) => add(`languages.${index}`, 'language', [language.language, language.fluency].filter(Boolean).join(', ')));
  return out;
}
