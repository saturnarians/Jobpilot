/**
 * A CV and cover letter for one job, made automatically for every application (docs/features/tailored-applications.md).
 *
 * Rules only, and grounded (AI may then reword the chosen points, checked word by word: composition/src/cv-rewording.ts): every sentence comes from the user's own resume (typed, imported from their CV, or read
 * from the uploaded CV) and their profile details. Tailoring chooses and orders; it never writes new claims. So it
 * can run without a review step of its own: what is sent is the user's own material, arranged for this job.
 *
 * - Relevance: words from the job's title, description and requirement lines, matched against each bullet, skill and
 *   project. Skills that appear in the posting count most.
 * - Work stays in the resume's order (reverse-chronological is what recruiters expect); inside each role the most
 *   relevant bullets come first and weak ones are trimmed, never all of them.
 * - Skills the posting mentions come first ("Relevant to this role"); projects are ordered by relevance (top 3).
 * - Header details missing from the resume come from the profile (name, email, phone, location, links), never
 *   sensitive answers such as salary or work authorisation.
 */
import type { Resume } from '../../resume/src/resume.ts';

export interface TailorJob { title?: string | null; company?: string | null; description?: string | null; requirements?: string[] | null }
export interface ProfileFact { key: string; value: string; verified: boolean }

const STOP = new Set(('a an and are as at be by for from has have in into is it its of on or our the their this to we will with you your ' +
  'who what which work working role team teams experience years year strong ability able skills skill including include using use ' +
  'knowledge understanding good great excellent plus preferred required requirements responsibilities about across within ' +
  'other more such well also both must should can may etc job candidate candidates looking join help build new').split(' '));

/** Words that carry meaning: lower case, tech names kept whole (node.js, c#, c++, ci/cd). */
export function terms(text: string | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const raw of (text ?? '').toLowerCase().match(/[a-z0-9][a-z0-9+#./-]*[a-z0-9+#]|[a-z0-9]/g) ?? []) {
    const word = stem(raw.replace(/[./-]+$/, ''));
    if (word.length >= 2 && !STOP.has(word) && !/^\d+$/.test(word)) out.add(word);
  }
  return out;
}

/** Light stemming, the same on both sides: services → service, payments → payment, building → build. */
function stem(word: string): string {
  if (word.length <= 4 || /[.+#/]/.test(word)) return word;
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ing') && word.length > 6) return word.slice(0, -3);
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) return word.slice(0, -1);
  return word;
}

const overlap = (text: string | undefined, wanted: Set<string>) => { let n = 0; for (const word of terms(text)) if (wanted.has(word)) n++; return n; };
const mentions = (job: Set<string>, phrase: string) => { const words = [...terms(phrase)]; return words.length > 0 && words.every((word) => job.has(word)); };

export interface Tailored { resume: Resume; relevantSkills: string[]; jobTerms: Set<string> }

export function tailorResume(resume: Resume, facts: ProfileFact[], job: TailorJob): Tailored {
  const jobTerms = terms([job.title, job.description, ...(job.requirements ?? [])].filter(Boolean).join('\n'));
  const out: Resume = structuredClone(resume);
  out.basics = withProfileHeader(out.basics ?? {}, facts);

  const relevantSkills: string[] = [];
  out.skills = (out.skills ?? []).map((group) => {
    const keywords = group.keywords ?? [];
    const hit = keywords.filter((word) => mentions(jobTerms, word));
    for (const word of hit) if (!relevantSkills.some((have) => have.toLowerCase() === word.toLowerCase())) relevantSkills.push(word);
    return { ...group, keywords: [...hit, ...keywords.filter((word) => !hit.includes(word))] };
  }).sort((a, b) => score(b.keywords, jobTerms) - score(a.keywords, jobTerms));

  // Skills count double inside bullets: "Built a Fastify service" matters more for a Fastify role.
  const weighted = new Set([...jobTerms, ...relevantSkills.flatMap((skill) => [...terms(skill)])]);
  out.work = (out.work ?? []).map((job, index) => {
    const highlights = job.highlights ?? [];
    const ranked = highlights.map((text, order) => ({ text, order, score: overlap(text, weighted) }))
      .sort((a, b) => b.score - a.score || a.order - b.order);
    const keep = index < 3 ? 5 : 3;
    // At least two bullets per role (the reader still needs context), then only those that touch the job.
    const chosen = ranked.filter((item, rank) => rank < 2 || (rank < keep && item.score > 0));
    return { ...job, highlights: chosen.map((item) => item.text) };
  });

  const projects = (out.projects ?? []).map((project, order) => ({
    project, order, score: overlap([project.name, project.summary, ...(project.highlights ?? []), ...(project.keywords ?? [])].join(' '), weighted),
  })).sort((a, b) => b.score - a.score || a.order - b.order);
  out.projects = projects.filter((item, rank) => rank < 3 && (item.score > 0 || rank < 1)).map((item) => item.project);

  if (out.certificates) out.certificates = [...out.certificates].sort((a, b) => overlap(b.name, weighted) - overlap(a.name, weighted));
  // Sections the resume did not have stay absent (no empty lists), so the result is exactly what the validator keeps.
  for (const key of ['skills', 'work', 'projects'] as const) if (!resume[key]) delete out[key];
  return { resume: out, relevantSkills: relevantSkills.slice(0, 12), jobTerms };
}

const score = (words: string[] | undefined, job: Set<string>) => (words ?? []).filter((word) => mentions(job, word)).length;

/** Header details from the profile, only where the resume has none. Only these keys: never sensitive answers. */
function withProfileHeader(basics: NonNullable<Resume['basics']>, facts: ProfileFact[]): NonNullable<Resume['basics']> {
  const fact = (...keys: string[]) => facts.find((item) => item.verified && keys.includes(item.key.trim().toLowerCase()) && item.value.trim())?.value.trim();
  const out = { ...basics };
  out.name ??= fact('full name', 'name');
  out.email ??= fact('email', 'email address');
  out.phone ??= fact('phone', 'phone number', 'mobile');
  out.url ??= fact('website', 'portfolio');
  if (!out.location?.city && !out.location?.region) {
    const place = fact('location', 'city');
    if (place) out.location = { ...(out.location ?? {}), city: place };
  }
  const profiles = [...(out.profiles ?? [])];
  for (const [network, key] of [['LinkedIn', 'linkedin'], ['GitHub', 'github']] as const) {
    const url = fact(key);
    if (url && !profiles.some((profile) => profile.network?.toLowerCase() === key)) profiles.push({ network, url });
  }
  if (profiles.length) out.profiles = profiles;
  return Object.fromEntries(Object.entries(out).filter(([, value]) => value !== undefined)) as typeof out;
}

const REGIONS = new Intl.DisplayNames(['en'], { type: 'region' });
const countryName = (code?: string) => { if (!code) return undefined; try { return REGIONS.of(code) ?? code; } catch { return code; } };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const when = (date?: string) => { if (!date) return ''; const [year, month] = date.split('-'); return month ? `${MONTHS[Number(month) - 1] ?? month} ${year}` : year!; };
const span = (start?: string, end?: string) => start || end ? `${when(start) || '…'} – ${end ? when(end) : 'Present'}` : '';
const join = (parts: Array<string | undefined | null>, separator: string) => parts.filter((part) => part && part.trim()).join(separator);

/** The CV text without a job: what the Resume page downloads and what the CV check reads back. */
export function renderBaseCv(resume: Resume): string {
  return renderCv(tailorResume(resume, [], { title: '', description: '' }));
}

/** Plain, single-column CV text: what applicant tracking systems read best. */
export function renderCv({ resume, relevantSkills }: Tailored): string {
  const b = resume.basics ?? {};
  const lines: string[] = [];
  const section = (title: string) => { lines.push('', title.toUpperCase()); };
  lines.push(b.name ?? 'Curriculum Vitae');
  if (b.label) lines.push(b.label);
  const place = join([b.location?.city, b.location?.region, countryName(b.location?.countryCode)], ', ');
  const links = (b.profiles ?? []).map((profile) => profile.url).filter(Boolean) as string[];
  const contact = join([b.email, b.phone, place, b.url, ...links], ' · ');
  if (contact) lines.push(contact);
  if (b.summary) { section('Summary'); lines.push(b.summary); }
  if (resume.work?.length) {
    section('Experience');
    for (const job of resume.work) {
      lines.push('', join([join([job.position, job.name], ' — '), job.location], ', ') + (span(job.startDate, job.endDate) ? `   ${span(job.startDate, job.endDate)}` : ''));
      if (job.summary) lines.push(job.summary);
      for (const point of job.highlights ?? []) lines.push(`• ${point}`);
    }
  }
  if (resume.skills?.length || relevantSkills.length) {
    section('Skills');
    if (relevantSkills.length) lines.push(`Relevant to this role: ${relevantSkills.join(', ')}`);
    for (const group of resume.skills ?? []) if (group.keywords?.length) lines.push(`${group.name ?? 'Skills'}: ${group.keywords.join(', ')}`);
  }
  if (resume.projects?.length) {
    section('Projects');
    for (const project of resume.projects) {
      lines.push('', join([project.name, project.keywords?.length ? project.keywords.join(', ') : undefined], ' | ') + (project.url ? ` — ${project.url}` : ''));
      if (project.summary) lines.push(project.summary);
      for (const point of project.highlights ?? []) lines.push(`• ${point}`);
    }
  }
  if (resume.education?.length) {
    section('Education');
    for (const school of resume.education) {
      lines.push(join([join([school.studyType, school.area], ' '), school.institution], ', ') + (span(school.startDate, school.endDate) ? `   ${span(school.startDate, school.endDate)}` : ''));
      if (school.score) lines.push(school.score);
    }
  }
  if (resume.certificates?.length) {
    section('Certifications');
    for (const cert of resume.certificates) lines.push(`• ${join([cert.name, cert.issuer, when(cert.date)], ', ')}`);
  }
  if (resume.languages?.length) { section('Languages'); lines.push(join(resume.languages.map((item) => join([item.language, item.fluency ? `(${item.fluency})` : ''], ' ')), ', ')); }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** CV summaries are often noun phrases ("Full-stack engineer with…"); in a letter that becomes "I am a full-stack engineer with…". */
function asSentence(text: string): string {
  const clean = text.replace(/[.!?]*$/, '.');
  if (/^(?:I|I'm|My|Over|With|As|Having|Since|For|After)\b/.test(clean)) return clean;
  const lowered = /^[A-Z][a-z]/.test(clean) ? clean.charAt(0).toLowerCase() + clean.slice(1) : clean;
  if (/^\d/.test(clean)) return `I bring ${lowered}`;
  return `I am ${/^[aeiou]/i.test(lowered) ? 'an' : 'a'} ${lowered}`;
}

/** Verbs a CV bullet usually starts with; "Built X" becomes "I built X" in the letter. */
const LEADING_VERB = /^(?:[A-Z][a-z]+(?:ed|ied)|Built|Led|Ran|Wrote|Made|Grew|Cut|Set|Won|Drove|Taught|Brought|Kept|Shipped|Owned|Spearheaded|Rebuilt|Rewrote|Took)\b/;

/** A short cover letter from the same material: the posting's role, the most relevant points, the matching skills. */
export function writeCoverLetter({ resume, relevantSkills, jobTerms }: Tailored, job: TailorJob): string {
  const b = resume.basics ?? {};
  const company = job.company?.trim();
  const title = job.title?.trim();
  const paragraphs: string[] = [company ? `Dear Hiring Team at ${company},` : 'Dear Hiring Manager,'];
  const opener = `I am applying for the ${title ? `${title} role` : 'role'}${company ? ` at ${company}` : ''}.`;
  const firstSentence = b.summary?.match(/^.+?[.!?](?:\s|$)/)?.[0]?.trim() ?? b.summary?.trim();
  paragraphs.push(join([opener, firstSentence ? asSentence(firstSentence) : undefined], ' '));

  // The two strongest points, from different roles where possible.
  const points = (resume.work ?? []).flatMap((role, roleIndex) => (role.highlights ?? []).map((text) => ({ role, roleIndex, text, score: overlap(text, jobTerms) })))
    .sort((a, b) => b.score - a.score || a.roleIndex - b.roleIndex);
  const chosen: typeof points = [];
  for (const point of points) {
    if (chosen.length >= 2) break;
    if (chosen.some((item) => item.roleIndex === point.roleIndex) && points.some((other) => other.roleIndex !== point.roleIndex && !chosen.includes(other))) continue;
    chosen.push(point);
  }
  const sentences = chosen.map(({ role, roleIndex, text }, index) => {
    // Two points from the same role name it once: "As X at Y, I built… There, I also cut…".
    const where = join([role.position, role.name], ' at ');
    const again = where && index > 0 && chosen[index - 1]!.roleIndex === roleIndex;
    const body = text.replace(/[.;\s]+$/, '');
    if (again) return LEADING_VERB.test(body) ? `There, I also ${body.charAt(0).toLowerCase()}${body.slice(1)}.` : `${body}.`;
    return LEADING_VERB.test(body)
      ? `${where ? `As ${where}, ` : ''}I ${body.charAt(0).toLowerCase()}${body.slice(1)}.`
      : `${where ? `As ${where}: ` : ''}${body}.`;
  });
  if (sentences.length) paragraphs.push(sentences.join(' '));
  if (relevantSkills.length >= 2) {
    const list = relevantSkills.slice(0, 5);
    paragraphs.push(`I work with ${list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list[0]}, which this role calls for.`);
  }
  paragraphs.push(`I would welcome the chance to discuss how I can contribute${company ? ` to ${company}` : ''}.`);
  paragraphs.push(join(['Kind regards,', b.name, join([b.email, b.phone], ' · ')], '\n'));
  return paragraphs.join('\n\n');
}

/** "Ada Okafor CV.pdf": stable for the same person, so the approved-submit check sees the same upload. */
export function cvFileName(resume: Resume): string {
  const name = (resume.basics?.name ?? '').replace(/[^\p{L}\p{N} ._-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return `${name || 'CV'}${name ? ' CV' : ''}.pdf`;
}
