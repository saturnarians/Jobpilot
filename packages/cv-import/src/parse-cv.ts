/**
 * Rules-only CV parser (docs/features/cv-import.md): text lines in, a JSON Resume draft out. No AI, no network.
 *
 * The approach follows the one OpenResume describes (lines from the PDF layout, then sections found by their headings,
 * then fields by pattern), written fresh here: OpenResume is AGPL-3.0, so none of its code is used.
 *
 * Steps: 1) find section headings; 2) the lines above the first heading are the header (name, headline, contacts);
 * 3) each section is split into entries around date ranges and bullet runs; 4) fields are picked by pattern.
 * Whatever cannot be placed is counted and listed, so the review screen can show what to add by hand.
 *
 * The output always passes parseResume(): every value is trimmed to its limit here.
 */
import { parseResume, type Resume } from '../../resume/src/resume.ts';

/** One visual line of the CV. `size` is the font size when known (PDF), else 0. */
export interface CvLine { text: string; size: number }

export type SectionKey = 'summary' | 'work' | 'education' | 'skills' | 'projects' | 'certificates' | 'languages' | 'other';

export interface ParseReport {
  /** Lines found under each section heading (header lines are counted as "basics"). */
  sections: Partial<Record<SectionKey | 'basics', number>>;
  /** Lines the rules could not place anywhere useful (sections JobPilot does not keep are not counted). */
  unplaced: number;
  /** Headings were found: without any, only the header details can be read. */
  headingsFound: number;
  /** The CV's own lines that went nowhere (sections JobPilot does not keep included), for the review screen. */
  notImported: string[];
}

export interface ParsedCv { resume: Resume; report: ParseReport }

// ---------------------------------------------------------------------------------------------------------------------
// Headings

const HEADINGS: Record<Exclude<SectionKey, never>, string[]> = {
  summary: ['summary', 'professional summary', 'profile', 'professional profile', 'about', 'about me', 'objective', 'career objective',
    'personal statement', 'overview', 'career summary', 'executive summary', 'personal profile'],
  work: ['experience', 'work experience', 'professional experience', 'employment', 'employment history', 'work history', 'career history',
    'relevant experience', 'internships', 'internship', 'internship experience', 'experience and internships', 'professional background', 'work'],
  education: ['education', 'academic background', 'education and training', 'academic qualifications', 'educational background', 'academics',
    'education and certifications', 'qualifications'],
  skills: ['skills', 'technical skills', 'core skills', 'key skills', 'core competencies', 'competencies', 'technologies', 'tech stack', 'tools',
    'skills and tools', 'technical proficiencies', 'expertise', 'areas of expertise', 'skills and technologies', 'technical expertise', 'stack'],
  projects: ['projects', 'personal projects', 'selected projects', 'key projects', 'side projects', 'open source', 'portfolio', 'project experience',
    'academic projects', 'notable projects'],
  certificates: ['certifications', 'certificates', 'licenses and certifications', 'courses and certifications', 'certifications and courses',
    'courses', 'training', 'licenses', 'professional certifications', 'certification'],
  languages: ['languages', 'spoken languages', 'language skills', 'language'],
  other: ['awards', 'honors', 'honours', 'achievements', 'awards and honors', 'publications', 'volunteering', 'volunteer experience',
    'interests', 'hobbies', 'references', 'activities', 'leadership', 'extracurricular activities', 'extracurriculars', 'contact',
    'contact information', 'personal details', 'personal information', 'hobbies and interests', 'referees', 'memberships', 'affiliations'],
};
const HEADING_LOOKUP = new Map<string, SectionKey>(Object.entries(HEADINGS).flatMap(([key, names]) => names.map((name) => [name, key as SectionKey])));

const HEADING_TAILS = new Set(['history', 'details', 'information', 'highlights', 'background', 'summary', 'section', 'and tools', 'tools']);
const normalizeHeading = (text: string) => text.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();

function headingOf(line: CvLine, bodySize: number): SectionKey | null {
  const text = line.text.trim().replace(/[:：]$/, '');
  if (!text || text.length > 48 || BULLET.test(line.text)) return null;
  const normalized = normalizeHeading(text);
  if (!normalized || normalized.split(' ').length > 5) return null;
  const exact = HEADING_LOOKUP.get(normalized);
  if (exact) return exact;
  // "Work Experience & Internships", "Skills and Tools", "Education History": a known heading followed only by another
  // heading word. "Experience with React" is not a heading (the rest is not a heading word).
  for (const [name, key] of HEADING_LOOKUP) {
    if (!normalized.startsWith(`${name} `)) continue;
    const rest = normalized.slice(name.length).trim().replace(/^and /, '');
    if (HEADING_LOOKUP.has(rest) || HEADING_TAILS.has(rest)) return key;
  }
  // "WORK EXPERIENCE & INTERNSHIPS", "Skills / Tools": looks like a heading and starts with a known one.
  const looksLikeHeading = text === text.toUpperCase() && /[A-Z]/.test(text) || (bodySize > 0 && line.size >= bodySize + 1.5);
  if (!looksLikeHeading) return null;
  for (const [name, key] of HEADING_LOOKUP) if (normalized.startsWith(`${name} `) || normalized.endsWith(` ${name}`)) return key;
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Patterns

const BULLET = /^\s*(?:[•‣⁃∙▪▫●◦■□·➢➤►▶✓✔*•▪●◦‣⁃·■□➢➤►▶✓✔-]|[–—]|\d{1,2}[.)])\s+/;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE = /(?:\+?\(?\d[\d\s().-]{6,}\d)/g;
const URL_LIKE = /\b(?:https?:\/\/)?(?:www\.)?(?:[a-z0-9-]+\.)+(?:com|dev|io|me|net|org|co|app|tech|xyz|ng|uk|ai|site|page|blog|codes|design|so)(?:\/[^\s|,;()]*)?/gi;
const MONTHS: Record<string, string> = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', sept: '09', oct: '10', nov: '11', dec: '12' };
const DATE = String.raw`(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+(?:19|20)\d{2}|(?:0?[1-9]|1[0-2])[\/.-](?:19|20)\d{2}|(?:19|20)\d{2}[\/.-](?:0?[1-9]|1[0-2])\b|(?:19|20)\d{2})`;
const OPEN_END = String.raw`(?:present|current(?:ly)?|now|ongoing|today|date|till date|to date)`;
const RANGE = new RegExp(String.raw`(${DATE})\s*(?:-|–|—|to|until|~|→)\s*(${DATE}|${OPEN_END})`, 'i');
const SINGLE_DATE = new RegExp(String.raw`(?:expected|graduat(?:ed|ion)|class of|since)?\s*(${DATE})`, 'i');
const JOB_WORDS = /\b(engineer|developer|programmer|manager|intern|internship|designer|analyst|lead|consultant|scientist|architect|officer|specialist|assistant|director|founder|co-?founder|head|administrator|coordinator|technician|associate|researcher|teacher|tutor|instructor|writer|editor|executive|representative|accountant|auditor|nurse|doctor|lawyer|attorney|marketer|strategist|owner|president|vp|cto|ceo|cfo|coo|chief|devops|sre|qa|tester|trainee|apprentice|fellow|volunteer|mentor|freelance(?:r)?|contractor|staff|principal|senior|junior|supervisor|advisor|agent|operator|clerk|secretary|cashier|chef|driver|technologist|ambassador|member|partner|product|support)\b/i;
const SCHOOL_WORDS = /\b(university|universit[éey]|college|institute|institution|school|academy|polytechnic|politecnico|bootcamp|faculty|hochschule|campus)\b/i;
const DEGREE = /\b(ph\.?\s?d|doctorate|m\.?\s?sc|msc|m\.?\s?eng|meng|m\.?\s?a\b|m\.?\s?s\b|mba|master(?:'?s)?|b\.?\s?sc|bsc|b\.?\s?eng|beng|b\.?\s?tech|btech|b\.?\s?a\b|b\.?\s?s\b|bachelor(?:'?s)?|associate(?:'?s)? degree|hnd|ond|nce|diploma|certificate|a[- ]levels?|o[- ]levels?|ssce|waec|high school diploma|ged)\b\.?/i;
const LOCATION_WORDS = /^(remote|hybrid|on-?site|onsite|worldwide|anywhere)$/i;

const regionNames = (() => {
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  const map = new Map<string, string>();
  for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
    const code = String.fromCharCode(a, b);
    try { const name = names.of(code); if (name && name !== code) map.set(name.toLowerCase(), code); } catch { /* not a region */ }
  }
  for (const [alias, code] of [['usa', 'US'], ['us', 'US'], ['u.s.', 'US'], ['u.s.a.', 'US'], ['uk', 'GB'], ['u.k.', 'GB'], ['england', 'GB'], ['scotland', 'GB'], ['wales', 'GB'], ['uae', 'AE']] as const) map.set(alias, code);
  return map;
})();

const clip = (text: string | undefined, max: number) => {
  const value = text?.replace(/\s+/g, ' ').trim();
  if (!value) return undefined;
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
};
const stripBullet = (text: string) => text.replace(BULLET, '').trim();
const titleCase = (text: string) => text.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_match, lead: string, letter: string) => lead + letter.toUpperCase());

/** "Jan 2022" → 2022-01, "03/2021" → 2021-03, "2020" → 2020. */
export function normalizeDate(token: string): string | undefined {
  const text = token.trim().toLowerCase().replace(/[.,]/g, ' ').replace(/\s+/g, ' ');
  let match = text.match(/^([a-z]+) ((?:19|20)\d{2})$/);
  if (match) { const month = MONTHS[match[1]!.slice(0, match[1]!.startsWith('sept') ? 4 : 3)]; return month ? `${match[2]}-${month}` : match[2]; }
  match = text.match(/^(\d{1,2})[/ -]((?:19|20)\d{2})$/);
  if (match) return `${match[2]}-${match[1]!.padStart(2, '0')}`;
  match = text.match(/^((?:19|20)\d{2})[/ -](\d{1,2})$/);
  if (match) return `${match[1]}-${match[2]!.padStart(2, '0')}`;
  match = text.match(/^((?:19|20)\d{2})$/);
  return match ? match[1] : undefined;
}

interface Dates { startDate?: string; endDate?: string; current: boolean; text: string }
function findDates(text: string): Dates | null {
  const range = text.match(RANGE);
  if (range) {
    const open = new RegExp(`^${OPEN_END}$`, 'i').test(range[2]!.trim());
    return { startDate: normalizeDate(range[1]!), endDate: open ? undefined : normalizeDate(range[2]!), current: open, text: range[0] };
  }
  const single = text.match(SINGLE_DATE);
  if (single && /(?:19|20)\d{2}/.test(single[1]!)) return { endDate: normalizeDate(single[1]!), current: false, text: single[0] };
  return null;
}

const removeText = (text: string, part: string) => text.replace(part, ' ').replace(/\(\s*\)/g, ' ').replace(/\s*[|,–—·•-]\s*$/g, '').replace(/^\s*[|,–—·•-]\s*/g, '').replace(/\s+/g, ' ').trim();
const SEGMENT_SPLIT = /\s+[|·•–—]\s+|\s+-\s+|\s{3,}|\t+/;

function phoneIn(text: string): string | undefined {
  for (const candidate of text.match(PHONE) ?? []) {
    const digits = candidate.replace(/\D/g, '');
    if (/^\s*(?:19|20)\d{2}\s*[-–]\s*(?:19|20)\d{2}\s*$/.test(candidate)) continue;
    if (digits.length >= 10 && digits.length <= 15 || candidate.trim().startsWith('+') && digits.length >= 8 && digits.length <= 15) return candidate.trim();
  }
  return undefined;
}

function urlsIn(text: string): string[] {
  const withoutEmails = text.replace(new RegExp(EMAIL.source, 'g'), ' ');
  return [...withoutEmails.matchAll(URL_LIKE)].map((match) => match[0].replace(/[.)]+$/, ''))
    .map((link) => /^https?:\/\//i.test(link) ? link : `https://${link}`)
    .filter((link) => { try { return Boolean(new URL(link).hostname.includes('.')); } catch { return false; } });
}

function locationOf(segment: string): { city?: string; region?: string; countryCode?: string } | null {
  const text = segment.replace(/^(?:location|address|based in)\s*[:\-]?\s*/i, '').trim();
  if (!text || /\d|@/.test(text) || text.length > 60) return null;
  const parts = text.split(/\s*,\s*/).filter(Boolean);
  if (parts.length < 1 || parts.length > 3 || parts.some((part) => !/^\p{Lu}[\p{L}.' -]*$/u.test(part) || part.split(' ').length > 4)) return null;
  const last = parts[parts.length - 1]!;
  const code = regionNames.get(last.toLowerCase()) ?? (/^[A-Z]{2}$/.test(last) && parts.length > 1 ? last : undefined);
  if (parts.length === 1) return code ? { countryCode: code } : null;
  return { city: parts[0], region: code ? (parts.length === 3 ? parts[1] : undefined) : parts.slice(1).join(', '), countryCode: code };
}

// ---------------------------------------------------------------------------------------------------------------------
// Sections

interface Section { key: SectionKey; title: string; lines: CvLine[] }

function splitSections(lines: CvLine[]): { header: CvLine[]; sections: Section[]; headings: number } {
  const sizes = lines.map((line) => line.size).filter((size) => size > 0).sort((a, b) => a - b);
  const bodySize = sizes.length ? sizes[Math.floor(sizes.length / 2)]! : 0;
  const keys = lines.map((line) => headingOf(line, bodySize));
  // A heading JobPilot does not know ("Volunteer Work", "Mentorship") is set in the same type as the known ones: give it
  // its own section so its lines do not run into the one above. Job titles in bold body type stay below that size.
  const headingSize = Math.min(...lines.filter((line, index) => keys[index] && line.size > bodySize).map((line) => line.size));
  const unknownHeading = (line: CvLine) => line.size >= headingSize - 0.1 && line.text.trim().length <= 40 && !/\d|@/.test(line.text)
    && !BULLET.test(line.text) && line.text.trim().split(/\s+/).length <= 5;
  const header: CvLine[] = [];
  const sections: Section[] = [];
  let current: Section | null = null;
  let headings = 0;
  for (const [index, line] of lines.entries()) {
    const key: SectionKey | null = keys[index] ?? (current && unknownHeading(line) ? 'other' : null);
    if (key) { if (keys[index]) headings++; current = { key, title: line.text.trim(), lines: [] }; sections.push(current); continue; }
    (current ? current.lines : header).push(line);
  }
  return { header, sections, headings };
}

// ---------------------------------------------------------------------------------------------------------------------
// Basics

function parseBasics(header: CvLine[], everything: CvLine[]): { basics: NonNullable<Resume['basics']>; leftover: string[] } {
  const basics: NonNullable<Resume['basics']> = {};
  const used = new Set<number>();
  const all = everything.map((line) => line.text).join('\n');
  basics.email = all.match(EMAIL)?.[0];
  // Contacts usually sit in the header; fall back to the whole CV (some put them in a sidebar "Contact" section).
  const headerText = header.map((line) => line.text).join('\n');
  basics.phone = clip(phoneIn(headerText) ?? phoneIn(all), 40);
  // LinkedIn and GitHub profiles can be anywhere; a personal website only from the header (not a project's link).
  const headerLinks = new Set(urlsIn(headerText));
  const links = [...new Set([...headerLinks, ...urlsIn(all)])];
  const profiles: NonNullable<NonNullable<Resume['basics']>['profiles']> = [];
  for (const link of links) {
    const url = new URL(link);
    const host = url.hostname.replace(/^www\./, '');
    const user = url.pathname.split('/').filter(Boolean);
    if (host === 'linkedin.com' && user[0] === 'in' && user[1] && !profiles.some((p) => p.network === 'LinkedIn')) {
      profiles.push({ network: 'LinkedIn', username: user[1], url: `https://www.linkedin.com/in/${user[1]}` });
    } else if (host === 'github.com' && user[0] && !profiles.some((p) => p.network === 'GitHub')) {
      profiles.push({ network: 'GitHub', username: user[0], url: `https://github.com/${user[0]}` });
    } else if (!['linkedin.com', 'github.com'].includes(host) && !basics.url && headerLinks.has(link)) {
      basics.url = url.toString();
    }
  }
  if (profiles.length) basics.profiles = profiles;

  for (const [index, line] of header.entries()) {
    const text = line.text.trim();
    const contact = EMAIL.test(text) || Boolean(phoneIn(text)) || urlsIn(text).length > 0;
    if (!basics.name) {
      const words = text.split(/\s+/);
      if (!contact && !/\d/.test(text) && words.length >= 2 && words.length <= 5 && text.length <= 60
        && words.every((word) => /^[\p{Lu}][\p{L}.'-]*$/u.test(word) || word === word.toUpperCase())) {
        basics.name = text === text.toUpperCase() ? titleCase(text) : text;
        used.add(index);
        // The next short line that is not a contact line is the headline ("Full-Stack Engineer").
        const next = header[index + 1]?.text.trim();
        if (next && next.length <= 100 && next.split(/\s+/).length <= 12 && !EMAIL.test(next) && !phoneIn(next) && !urlsIn(next).length && !locationOf(next)) {
          basics.label = next.replace(/\s*[|·•]\s*/g, ' · ');
          used.add(index + 1);
        }
        continue;
      }
    }
    let placed = false;
    for (const segment of text.split(/\s*[|·•;]\s*|\s{3,}/)) {
      const place = !basics.location && !EMAIL.test(segment) ? locationOf(segment) : null;
      if (place) { basics.location = Object.fromEntries(Object.entries(place).filter(([, value]) => value)) as typeof basics.location; placed = true; }
    }
    if (contact || placed) used.add(index);
  }
  const leftover = header.filter((_line, index) => !used.has(index)).map((line) => line.text.trim());
  return { basics: Object.fromEntries(Object.entries(basics).filter(([, value]) => value !== undefined)) as typeof basics, leftover };
}

// ---------------------------------------------------------------------------------------------------------------------
// Entries (work, education, projects)

interface Entry { header: string[]; bullets: string[]; prose: string[]; dates: Dates | null }

/** Splits a section into entries: a new one starts at a heading-like line after bullets, or at a second date line. */
function splitEntries(lines: CvLine[], startsNew: (text: string, entry: Entry) => boolean = () => false): Entry[] {
  const entries: Entry[] = [];
  let entry: Entry | null = null;
  for (const line of lines) {
    const raw = line.text.trim();
    if (!raw) continue;
    const bullet = BULLET.test(line.text);
    const text = bullet ? stripBullet(raw) : raw;
    const dates = findDates(text);
    const isProse = !bullet && text.split(/\s+/).length >= 12 && !dates;
    const fresh = !entry
      || (!bullet && !isProse && (entry.bullets.length > 0 || entry.prose.length > 0))
      || (!bullet && dates && entry.dates)
      || (!bullet && !isProse && startsNew(text, entry));
    if (fresh) { entry = { header: [], bullets: [], prose: [], dates: null }; entries.push(entry); }
    const current = entry!;
    if (bullet) { current.bullets.push(text); continue; }
    if (isProse) { current.prose.push(text); continue; }
    if (dates && !current.dates) {
      current.dates = dates;
      const rest = removeText(text, dates.text);
      if (rest) current.header.push(rest);
      continue;
    }
    // A line without bullet or date after the header: a wrapped bullet or a one-line summary.
    if (current.header.length >= 3) current.prose.push(text); else current.header.push(text);
  }
  return entries.filter((item) => item.header.length || item.bullets.length || item.prose.length);
}

/** Title, company and place pieces on one line: "Software Engineer, Paystack" and "Engineer at Paystack" are two. */
const pieces = (text: string) => text.split(new RegExp(String.raw`${SEGMENT_SPLIT.source}|,\s+|\s+(?:at|@)\s+`, 'i')).filter((piece) => piece.trim()).length;

/**
 * Entries for a section written without bullet marks (common in Word CVs): each date line anchors one entry. The short
 * lines just above it (or just below it, when every entry starts with its dates) are its title, company and place;
 * all other lines are its description. Returns null when no line looks like an entry's dates.
 */
function anchoredEntries(lines: CvLine[]): Entry[] | null {
  const texts = lines.map((line) => line.text.trim()).filter(Boolean);
  // A year inside a sentence ("grew sales 30% in 2021") is not an entry's dates.
  const dated = texts.map((text) => { const dates = findDates(text); return dates && (RANGE.test(text) || text.split(/\s+/).length <= 6) ? dates : null; });
  const anchors = dated.flatMap((dates, index) => dates ? [index] : []);
  if (!anchors.length) return null;
  const short = (text: string) => text.split(/\s+/).length <= 8 && !/[.!?;]$/.test(text);
  const isPlace = (text: string) => LOCATION_WORDS.test(text) || Boolean(locationOf(text));
  const restOf = (index: number) => removeText(texts[index]!, dated[index]!.text);
  const datesFirst = anchors[0] === 0;
  const starts = anchors.map((anchor, i) => {
    if (datesFirst || i === 0) return datesFirst ? anchor : 0;
    let start = anchor;
    let wanted = Math.max(0, 2 - pieces(restOf(anchor)));
    while (start > anchors[i - 1]! + 1 && short(texts[start - 1]!)) {
      const place = isPlace(texts[start - 1]!);
      if (!place && wanted <= 0) break;
      start--;
      if (!place) wanted -= pieces(texts[start]!);
    }
    return start;
  });
  return anchors.map((anchor, i) => {
    const below = texts.slice(anchor + 1, starts[i + 1] ?? texts.length);
    const rest = restOf(anchor);
    const header = [...texts.slice(starts[i]!, anchor), ...(rest ? [rest] : [])];
    let take = 0;
    if (datesFirst) for (let wanted = 2 - pieces(rest); take < below.length && wanted > 0 && short(below[take]!); take++) wanted -= pieces(below[take]!);
    return { header: [...header, ...below.slice(0, take)], bullets: below.slice(take), prose: [], dates: dated[anchor]! };
  });
}

function segmentsOf(header: string[]): string[] {
  return header.flatMap((line) => line.split(SEGMENT_SPLIT)).flatMap((segment) => {
    const at = segment.match(/^(.+?)\s+(?:at|@)\s+(.+)$/i);
    return at && JOB_WORDS.test(at[1]!) ? [at[1]!, at[2]!] : [segment];
  }).map((segment) => segment.replace(/^[,;:\s]+|[,;:\s]+$/g, '').trim()).filter(Boolean);
}

function parseWork(lines: CvLine[]): NonNullable<Resume['work']> {
  const entries = lines.some((line) => BULLET.test(line.text)) ? splitEntries(lines) : anchoredEntries(lines) ?? splitEntries(lines);
  return entries.map((entry) => {
    const segments = segmentsOf(entry.header);
    let location: string | undefined;
    const rest: string[] = [];
    for (const segment of segments) {
      if (!location && (LOCATION_WORDS.test(segment) || locationOf(segment) && !JOB_WORDS.test(segment))) location = segment;
      else rest.push(...(rest.length === 0 && segment.includes(', ') && !JOB_WORDS.test(segment.split(', ')[1]!) && JOB_WORDS.test(segment.split(', ')[0]!) ? segment.split(', ', 2) : [segment]));
    }
    const positionIndex = rest.findIndex((segment) => JOB_WORDS.test(segment));
    const position = positionIndex >= 0 ? rest[positionIndex] : rest[0];
    const name = rest.find((_segment, index) => index !== (positionIndex >= 0 ? positionIndex : 0));
    return {
      name: clip(name, 200), position: clip(position, 200), location: clip(location, 200),
      startDate: entry.dates?.startDate, endDate: entry.dates?.current ? undefined : entry.dates?.endDate,
      summary: clip(entry.prose.join(' '), 4000),
      highlights: entry.bullets.slice(0, 50).map((line) => clip(line, 1000)!).filter(Boolean),
    };
  }).filter((job) => job.name || job.position);
}

function parseEducation(lines: CvLine[]): NonNullable<Resume['education']> {
  return splitEntries(lines, (text, entry) => SCHOOL_WORDS.test(text) && entry.header.some((line) => SCHOOL_WORDS.test(line))).map((entry) => {
    // "College of Art, Diploma" / "University of Lagos, B.Sc. Computer Science": school and degree in one comma list.
    const segments = segmentsOf(entry.header).flatMap((segment) => SCHOOL_WORDS.test(segment) && DEGREE.test(segment) ? segment.split(/\s*,\s*/) : [segment]);
    const all = [...entry.header, ...entry.bullets, ...entry.prose].join(' | ');
    const institution = segments.find((segment) => SCHOOL_WORDS.test(segment)) ?? segments.find((segment) => !DEGREE.test(segment));
    const degreeSegment = segments.find((segment) => segment !== institution && DEGREE.test(segment));
    const score = all.match(/\b(?:c?gpa|grade)\s*[:\-]?\s*([\d.]+\s*(?:\/\s*[\d.]+)?)/i)?.[0]
      ?? all.match(/\b(first class(?: honou?rs)?|second class (?:upper|lower)(?: division)?|2:1|2:2|distinction|merit|summa cum laude|magna cum laude|cum laude)\b/i)?.[0];
    let studyType: string | undefined;
    let area: string | undefined;
    if (degreeSegment) {
      const degree = degreeSegment.match(DEGREE)!;
      studyType = degree[0].replace(/\s+/g, ' ').trim();
      area = degreeSegment.slice((degree.index ?? 0) + degree[0].length).replace(score ?? '\u0000', '')
        .replace(/^\s*(?:\(\w+\))?\s*(?:in|of|,|-|–|:)?\s*/i, '').replace(/[\s,;(]+$/, '').trim() || undefined;
      if (!area) area = segments.find((segment) => segment !== institution && segment !== degreeSegment && !LOCATION_WORDS.test(segment) && !locationOf(segment) && segment !== score);
    }
    const coursesLine = [...entry.bullets, ...entry.prose, ...entry.header].find((line) => /^(?:relevant )?(?:coursework|courses|modules)\s*:/i.test(line));
    const courses = coursesLine?.replace(/^[^:]+:\s*/, '').split(/\s*[,;]\s*/).map((course) => clip(course, 200)!).filter(Boolean).slice(0, 50);
    return {
      institution: clip(institution, 200), studyType: clip(studyType, 200), area: clip(area, 200),
      startDate: entry.dates?.startDate, endDate: entry.dates?.current ? undefined : entry.dates?.endDate,
      score: clip(score, 40), courses: courses?.length ? courses : undefined,
    };
  }).filter((school) => school.institution || school.studyType);
}

function parseProjects(lines: CvLine[]): NonNullable<Resume['projects']> {
  return splitEntries(lines).map((entry) => {
    const all = [...entry.header, ...entry.bullets, ...entry.prose];
    const url = all.flatMap(urlsIn)[0];
    const stackLine = all.find((line) => /^(?:tech(?:nologies)?|stack|tech stack|built with|tools)\s*:/i.test(line));
    const segments = segmentsOf(entry.header.filter((line) => line !== stackLine).map((line) => line.replace(URL_LIKE, '').trim()).filter(Boolean));
    const keywordSegment = segments.slice(1).find((segment) => segment.includes(',') && segment.split(',').length >= 2);
    const keywords = (stackLine?.replace(/^[^:]+:\s*/, '') ?? keywordSegment ?? '').split(/\s*[,;/]\s*/).map((word) => clip(word, 80)!).filter(Boolean).slice(0, 50);
    return {
      name: clip(segments[0], 200), url,
      summary: clip([...segments.slice(1).filter((segment) => segment !== keywordSegment), ...entry.prose].join(' ') || undefined, 4000),
      startDate: entry.dates?.startDate, endDate: entry.dates?.current ? undefined : entry.dates?.endDate,
      highlights: entry.bullets.filter((line) => line !== stackLine).slice(0, 50).map((line) => clip(line, 1000)!).filter(Boolean),
      keywords: keywords.length ? keywords : undefined,
    };
  }).filter((project) => project.name);
}

function parseSkills(lines: CvLine[]): { skills: NonNullable<Resume['skills']>; unplaced: string[] } {
  const groups = new Map<string, { name: string; keywords: string[] }>();
  const unplaced: string[] = [];
  const add = (groupName: string, words: string[]) => {
    const key = groupName.toLowerCase();
    const group = groups.get(key) ?? { name: groupName, keywords: [] };
    for (const word of words) {
      const clean = clip(word.replace(/^[-–•·\s]+|[.\s]+$/g, ''), 80);
      if (clean && group.keywords.length < 50 && !group.keywords.some((item) => item.toLowerCase() === clean.toLowerCase())) group.keywords.push(clean);
    }
    if (group.keywords.length) groups.set(key, group);
  };
  for (const line of lines) {
    const text = stripBullet(line.text.trim());
    if (!text) continue;
    const category = text.match(/^([^:]{2,40}):\s*(.+)$/);
    if (category) { add(category[1]!.trim(), category[2]!.split(/\s*[,;|•·]\s*/)); continue; }
    const parts = text.split(/\s*[,;|•·]\s*|\s{3,}/).filter(Boolean);
    if (parts.length > 1 || text.split(/\s+/).length <= 4) add('Skills', parts);
    else unplaced.push(text);
  }
  return { skills: [...groups.values()].slice(0, 40), unplaced };
}

function parseCertificates(lines: CvLine[]): NonNullable<Resume['certificates']> {
  return lines.map((line) => stripBullet(line.text.trim())).filter(Boolean).slice(0, 40).map((text) => {
    const dates = findDates(text);
    const url = urlsIn(text)[0];
    const rest = removeText(url ? text.replace(/(?:https?:\/\/)?\S+\.\S+/, '') : text, dates?.text ?? '');
    const parts = rest.split(/\s+[|–—-]\s+|\s*,\s*(?=[A-Z])|\s+by\s+|\s+from\s+/i).map((part) => part.trim()).filter(Boolean);
    return { name: clip(parts[0], 200), issuer: clip(parts[1], 200), date: dates?.endDate ?? dates?.startDate, url };
  }).filter((cert) => cert.name);
}

function parseLanguages(lines: CvLine[]): NonNullable<Resume['languages']> {
  return lines.flatMap((line) => stripBullet(line.text.trim()).split(/\s*[,;|•·]\s*(?![^()]*\))/)).filter(Boolean).slice(0, 40).map((item) => {
    const match = item.match(/^([\p{L} ]{2,40}?)\s*(?:\(([^)]+)\)|[:\-–—]\s*(.+))?$/u);
    return match ? { language: clip(match[1], 60), fluency: clip(match[2] ?? match[3], 60) } : { language: clip(item, 60) };
  }).filter((language) => language.language && language.language.split(' ').length <= 3);
}

// ---------------------------------------------------------------------------------------------------------------------

/** Turns CV lines into a JSON Resume draft plus a report of what was found. Never throws on odd input. */
export function parseCv(input: CvLine[]): ParsedCv {
  const lines = input.map((line) => ({ text: line.text.replace(/\s+/g, ' ').trim(), size: line.size })).filter((line) => line.text).slice(0, 2_000);
  const { header, sections, headings } = splitSections(lines);
  const { basics, leftover } = parseBasics(header, lines);
  const report: ParseReport = { sections: { basics: header.length }, unplaced: leftover.length, headingsFound: headings, notImported: [...leftover] };
  const draft: Resume = { basics };
  const append = <K extends keyof Resume>(key: K, items: NonNullable<Resume[K]>) => {
    const existing = (draft[key] ?? []) as unknown[];
    (draft as Record<string, unknown>)[key] = [...existing, ...(items as unknown[])].slice(0, 40);
  };
  for (const section of sections) {
    report.sections[section.key] = (report.sections[section.key] ?? 0) + section.lines.length;
    switch (section.key) {
      case 'summary': basics.summary = clip([basics.summary, section.lines.map((line) => stripBullet(line.text)).join(' ')].filter(Boolean).join(' '), 4000); break;
      case 'work': append('work', parseWork(section.lines)); break;
      case 'education': append('education', parseEducation(section.lines)); break;
      case 'projects': append('projects', parseProjects(section.lines)); break;
      case 'certificates': append('certificates', parseCertificates(section.lines)); break;
      case 'languages': append('languages', parseLanguages(section.lines)); break;
      case 'skills': {
        const { skills, unplaced } = parseSkills(section.lines);
        report.unplaced += unplaced.length;
        report.notImported.push(...unplaced);
        for (const group of skills) {
          const existing = draft.skills?.find((item) => item.name?.toLowerCase() === group.name?.toLowerCase());
          if (existing) existing.keywords = [...new Set([...(existing.keywords ?? []), ...(group.keywords ?? [])])].slice(0, 50);
          else append('skills', [group]);
        }
        break;
      }
      case 'other': report.notImported.push(section.title, ...section.lines.map((line) => line.text)); break;
    }
  }
  report.notImported = report.notImported.slice(0, 100).map((line) => clip(line, 300)!).filter(Boolean);
  return { resume: safeResume(draft), report };
}

/** Drops anything the validator would refuse (e.g. a link it cannot parse) field by field, never the whole draft. */
export function safeResume(draft: Resume): Resume {
  try { return parseResume(draft); } catch { /* fall through to field-by-field */ }
  const keep: Resume = {};
  for (const key of Object.keys(draft) as Array<keyof Resume>) {
    try { Object.assign(keep, parseResume({ ...keep, [key]: draft[key] })); } catch { /* drop that section */ }
  }
  return parseResume(keep);
}
