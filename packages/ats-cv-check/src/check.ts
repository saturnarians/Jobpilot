/**
 * CV check (docs/features/cv-check.md): a score out of 100 for a resume in general, from rules only, so the same CV
 * always gets the same score and a change shows its effect at once. Five groups, as recruiters read a CV:
 *
 *   Impact 34      results with numbers, strong verbs, verbs not repeated, signs of growth or initiative
 *   Brevity 22     point length, points per role, overall length, filler words
 *   Style 20       no "I" or "we" in points, active voice, dates that make sense, contact details, no outdated parts
 *   Sections 14    summary, experience (or projects), education, skills
 *   Soft skills 10 communication, teamwork, leadership and problem solving shown in what you did (not listed as words)
 *
 * The level (entry, mid, senior) changes the targets: an intern is not marked down for a one-page CV or fewer
 * numbers. Every issue names the field to fix (`path`) and says how. Nothing here changes the resume.
 */
import type { Resume } from '../../resume/src/resume.ts';

export type Level = 'ENTRY' | 'MID' | 'SENIOR';
export type Group = 'IMPACT' | 'BREVITY' | 'STYLE' | 'SECTIONS' | 'SOFT_SKILLS';

export interface Issue {
  /** The field to change: `basics.summary`, `work.0.highlights.2`, `skills`, ... */
  path: string;
  /** The words concerned, shortened, so the user recognises the line. */
  excerpt?: string;
  fix: string;
  /** Where the Resume editor shows that field: /resume/experience#work-2 opens the third job. */
  edit: string;
}
export interface Check { id: string; group: Group; title: string; points: number; max: number; issues: Issue[] }
export interface CvCheck {
  score: number;
  level: Level;
  /** Why this level: shown so a wrong guess is easy to spot. */
  levelReason: string;
  groups: Record<Group, { points: number; max: number }>;
  checks: Check[];
}

const FIELDS: Record<string, string> = { name: 'b-name', email: 'b-email', phone: 'b-phone', location: 'b-city', profiles: 'b-linkedin', summary: 'b-summary', label: 'b-label' };

/** Where in the editor a field is changed: `work.2.highlights.1` → the third job on the Experience page. */
export function editLink(path: string): string {
  const [section, index] = path.split('.');
  const entry = index !== undefined && /^\d+$/.test(index);
  if (section === 'basics') return `/resume#${FIELDS[index ?? ''] ?? 'b-name'}`;
  if (section === 'work' || section === 'education') return `/resume/experience#${entry ? `${section}-${index}` : `${section}-title`}`;
  if (section === 'projects') return `/resume/skills#${entry ? `projects-${index}` : 'projects-title'}`;
  return '/resume/skills#skills';
}

// ---- Words -----------------------------------------------------------------------------------------------------

/** Past forms of verbs that show action. Present forms ("Build") count too, for a current role. */
export const STRONG = new Set(('accelerated achieved added analysed analyzed architected automated boosted built championed coached completed '
  + 'configured consolidated converted created cut debugged decreased defined delivered deployed designed developed directed doubled '
  + 'drove eliminated enabled engineered established expanded founded generated grew halved hired implemented improved increased '
  + 'initiated integrated introduced launched led lowered maintained managed mentored migrated modernised modernized negotiated '
  + 'optimised optimized organised organized owned pioneered planned presented prevented produced programmed published raised '
  + 'rebuilt redesigned reduced refactored replaced resolved restructured revamped saved scaled secured shipped simplified sold '
  + 'solved spearheaded standardised standardized streamlined strengthened taught tested trained transformed tripled upgraded won wrote '
  + 'researched documented coordinated collaborated partnered facilitated conducted ran set made taught brought found held kept')
  .split(' '));
export const IRREGULAR: Record<string, string> = { build: 'built', lead: 'led', run: 'ran', write: 'wrote', drive: 'drove', grow: 'grew', cut: 'cut', set: 'set',
  make: 'made', win: 'won', teach: 'taught', sell: 'sold', bring: 'brought', find: 'found', hold: 'held', keep: 'kept', own: 'owned' };
const pastOf = (word: string) => IRREGULAR[word] ?? (word.endsWith('e') ? `${word}d` : word.endsWith('y') && !/[aeiou]y$/.test(word) ? `${word.slice(0, -1)}ied` : `${word}ed`);
/** Whether a word is an action verb a CV point can open with (past or present form). */
export const isStrong = (word: string) => STRONG.has(word) || STRONG.has(pastOf(word)) || (word.endsWith('s') && STRONG.has(pastOf(word.slice(0, -1))));

const WEAK_OPENING = /^(responsible for|helped( to)?|assisted( in| with)?|worked (on|with)|involved in|duties included|tasked with|participated in|in charge of|handled|was responsible|i was|we were|did)\b/i;
export const FILLER = /\b(hard[- ]working|team player|detail[- ]oriented|results[- ]driven|go[- ]getter|synergy|think outside the box|self[- ]starter|highly motivated|passionate about|rock ?star|ninja|guru|best[- ]in[- ]class|proven track record)\b/i;
const PRONOUN = /\b(I|me|my|we|our|us)\b/;
const PASSIVE = /\b(was|were|been|being)\s+(\w+ed|built|led|made|given|taken|written|done|run|set|sold|won|taught)\b/i;
export const NUMBER = /\d|\b(one|two|three|four|five|six|seven|eight|nine|ten|twice|double[sd]?|half|dozens?|hundreds?|thousands?|millions?)\b/i;
const GROWTH = /\b(led|lead|leading|mentor(ed|ing)?|managed|manage|owned|own|promoted|hired|coached|trained|headed|spearheaded|architected|founded)\b/i;
const INITIATIVE = /\b(built|created|founded|organi[sz]ed|launched|won|started|initiated|volunteered|taught|published|shipped)\b/i;
const OUTDATED = /(?:^\s*(?:career )?objective\b)|(?:references (?:are )?available (?:up)?on request)/i;

/** Soft skills, as shown in what a person did. "Team player" in a skills list shows nothing. */
const SOFT: Array<{ name: string; shown: RegExp; fix: string }> = [
  { name: 'communication', shown: /\b(presented|wrote|written|documented|explained|published|spoke|blog|talks?|reported|communicat\w*|demo(ed)?)\b/i,
    fix: 'Show communication: a point where you presented, wrote or explained something, and to whom.' },
  { name: 'teamwork', shown: /\b(collaborat\w*|partner(ed)?|cross-functional|with (the |our )?(team|designers|engineers|product|stakeholders)|paired|together)\b/i,
    fix: 'Show teamwork: who you worked with, and what you achieved together.' },
  { name: 'leadership', shown: GROWTH,
    fix: 'Show leadership: something you led, owned or helped others do, even a small project.' },
  { name: 'problem solving', shown: /\b(solved|resolved|debugg\w*|fixed|diagnos\w*|reduced|improved|optimi[sz]ed|prevented|eliminated|root cause)\b/i,
    fix: 'Show problem solving: a problem you found, what you did, and what changed.' },
];

// ---- Reading the resume ----------------------------------------------------------------------------------------

interface Point { path: string; text: string }

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean);
const short = (text: string) => (text.length > 70 ? `${text.slice(0, 67)}…` : text);
const firstWord = (text: string) => (text.trim().match(/^[A-Za-z][a-z-]*/)?.[0] ?? '').toLowerCase();

/** Experience points: job highlights, and project highlights (which count fully at entry level). */
function points(resume: Resume): Point[] {
  return [
    ...(resume.work ?? []).flatMap((job, index) => (job.highlights ?? []).map((text, at) => ({ path: `work.${index}.highlights.${at}`, text }))),
    ...(resume.projects ?? []).flatMap((project, index) => (project.highlights ?? []).map((text, at) => ({ path: `projects.${index}.highlights.${at}`, text }))),
  ].filter((point) => point.text.trim());
}

/** "2021-03" / "2021" → months since year 0. Null when missing or unreadable. */
function month(value: string | undefined): number | null {
  const match = /^(\d{4})(?:-(\d{2}))?/.exec(value ?? '');
  return match ? Number(match[1]) * 12 + (match[2] ? Number(match[2]) - 1 : 0) : null;
}

/** Entry: a student, intern or graduate, or under 2 years of work. Senior: 6 years or more. */
export function levelOf(resume: Resume, now = new Date()): { level: Level; reason: string } {
  const today = now.getUTCFullYear() * 12 + now.getUTCMonth();
  const label = `${resume.basics?.label ?? ''} ${(resume.work ?? []).map((job) => job.position ?? '').join(' ')}`;
  const studying = (resume.education ?? []).some((school) => { const end = month(school.endDate); return end === null ? !!school.startDate : end > today; });
  const months = (resume.work ?? []).reduce((sum, job) => {
    const start = month(job.startDate);
    const end = month(job.endDate) ?? today;
    return start === null || end < start ? sum : sum + (end - start);
  }, 0);
  const years = Math.round(months / 12 * 10) / 10;
  const dated = (resume.work ?? []).some((job) => month(job.startDate) !== null);
  if (/\b(intern|internship|student|graduate|trainee|apprentice|junior|entry[- ]level)\b/i.test(label) || studying || years < 2) {
    return { level: 'ENTRY', reason: studying ? 'You are still studying.' : /\b(intern|student|graduate|trainee|apprentice|junior)\b/i.test(label) ? 'Your headline or a role says intern, student or junior.'           : dated ? `About ${years} years of work.` : 'No work dates found, so this assumes early career. Add start dates to your roles.' };
  }
  return years >= 6 ? { level: 'SENIOR', reason: `About ${years} years of work.` } : { level: 'MID', reason: `About ${years} years of work.` };
}

// ---- The check -------------------------------------------------------------------------------------------------

const TARGETS: Record<Level, { numbers: number; maxWords: number; minWords: number }> = {
  ENTRY: { numbers: 0.25, maxWords: 650, minWords: 120 },
  MID: { numbers: 0.4, maxWords: 1_000, minWords: 200 },
  SENIOR: { numbers: 0.5, maxWords: 1_300, minWords: 250 },
};
const MAX_ISSUES = 6;
const round = (value: number) => Math.round(value * 10) / 10;
const share = (part: number, whole: number, max: number, target = 1) => (whole ? round(Math.min(1, part / whole / target) * max) : 0);

export function checkCv(resume: Resume, now = new Date()): CvCheck {
  const { level, reason } = levelOf(resume, now);
  const target = TARGETS[level];
  const all = points(resume);
  const checks: Check[] = [];
  type Draft = Omit<Issue, 'edit'>;
  const add = (check: Omit<Check, 'issues' | 'points'> & { points: number; issues?: Draft[] }) =>
    checks.push({ ...check, points: round(Math.max(0, Math.min(check.max, check.points))),
      issues: (check.issues ?? []).slice(0, MAX_ISSUES).map((issue) => ({ ...issue, edit: editLink(issue.path) })) });
  const noPoints: Draft = { path: (resume.work ?? []).length ? 'work.0.highlights' : 'work', fix: 'Add what you did in each role as short points, one per line.' };

  // Impact.
  const unquantified = all.filter((point) => !NUMBER.test(point.text));
  add({ id: 'numbers', group: 'IMPACT', title: 'Results with numbers', max: 14, points: all.length ? share(all.length - unquantified.length, all.length, 14, target.numbers) : 0,
    issues: all.length ? unquantified.map((point) => ({ path: point.path, excerpt: short(point.text), fix: 'Add a number: how many, how much, how fast, or how often.' })) : [noPoints] });
  const weak = all.filter((point) => WEAK_OPENING.test(point.text.trim()) || !isStrong(firstWord(point.text)));
  add({ id: 'verbs', group: 'IMPACT', title: 'Strong action verbs', max: 10, points: all.length ? share(all.length - weak.length, all.length, 10, 0.8) : 0,
    issues: weak.map((point) => ({ path: point.path, excerpt: short(point.text),
      fix: WEAK_OPENING.test(point.text.trim()) ? 'Start with what you did ("Built…", "Led…", "Cut…"), not "Responsible for" or "Helped".' : 'Start with an action verb: Built, Led, Designed, Cut, Shipped…' })) });
  const openings = new Map<string, Point[]>();
  for (const point of all) { const verb = firstWord(point.text); if (verb) openings.set(verb, [...(openings.get(verb) ?? []), point]); }
  const repeated = [...openings.entries()].filter(([, uses]) => uses.length >= 3);
  add({ id: 'repetition', group: 'IMPACT', title: 'Varied verbs', max: 4, points: 4 - repeated.length * 2,
    issues: repeated.map(([verb, uses]) => ({ path: uses[2]!.path, excerpt: `"${verb}" starts ${uses.length} points`, fix: `Vary the verb: "${verb}" starts ${uses.length} points.` })) });
  const growth = all.some((point) => GROWTH.test(point.text));
  const initiative = all.some((point) => INITIATIVE.test(point.text));
  add({ id: 'growth', group: 'IMPACT', title: level === 'ENTRY' ? 'Initiative' : 'Growth and leadership', max: 6,
    points: level === 'ENTRY' ? (initiative || growth ? 6 : 3) : growth ? 6 : 0,
    issues: (level === 'ENTRY' ? initiative || growth : growth) ? [] : [{ path: 'work.0.highlights',
      fix: level === 'ENTRY' ? 'Show initiative: something you built, started, organised or won, at work, school or on your own.'
        : 'Show growth: something you led, owned or mentored, or a promotion.' }] });

  // Brevity.
  const longOrShort = all.filter((point) => { const count = words(point.text).length; return count > 30 || count < 4; });
  add({ id: 'point-length', group: 'BREVITY', title: 'Short, clear points', max: 8, points: all.length ? share(all.length - longOrShort.length, all.length, 8) : 0,
    issues: longOrShort.map((point) => ({ path: point.path, excerpt: short(point.text),
      fix: words(point.text).length > 30 ? `Cut to under 30 words (now ${words(point.text).length}): one result per point.` : 'Say a little more: what you did and what changed.' })) });
  const roles = (resume.work ?? []).map((job, index) => ({ index, count: (job.highlights ?? []).filter((text) => text.trim()).length, name: job.name ?? job.position ?? 'a role' }));
  const badRoles = roles.filter((role) => role.count === 0 || role.count > 8);
  add({ id: 'points-per-role', group: 'BREVITY', title: '2 to 8 points per role', max: 4, points: roles.length ? share(roles.length - badRoles.length, roles.length, 4) : (level === 'ENTRY' ? 4 : 0),
    issues: badRoles.map((role) => ({ path: `work.${role.index}.highlights`, excerpt: role.name,
      fix: role.count === 0 ? 'Add 2 to 5 points about what you did here.' : `Keep the strongest 6 (now ${role.count}).` })) });
  const text = resumeText(resume);
  const count = words(text).length;
  const lengthOk = count >= target.minWords && count <= target.maxWords;
  add({ id: 'length', group: 'BREVITY', title: level === 'ENTRY' ? 'About one page' : 'One to two pages', max: 6,
    points: lengthOk ? 6 : count > target.maxWords ? Math.max(0, 6 - (count - target.maxWords) / 100) : Math.max(0, 6 * count / target.minWords),
    issues: lengthOk ? [] : [{ path: count > target.maxWords ? 'work' : 'basics.summary', excerpt: `${count} words`,
      fix: count > target.maxWords ? `Cut to about ${target.maxWords} words (now ${count}): drop older or weaker points.` : `Add more about what you did (now ${count} words).` }] });
  const fillers = [...(resume.basics?.summary ? [{ path: 'basics.summary', text: resume.basics.summary }] : []), ...all].filter((point) => FILLER.test(point.text));
  add({ id: 'filler', group: 'BREVITY', title: 'No filler words', max: 4, points: 4 - fillers.length * 1.5,
    issues: fillers.map((point) => ({ path: point.path, excerpt: point.text.match(FILLER)![0], fix: `Replace "${point.text.match(FILLER)![0]}" with something you did that shows it.` })) });

  // Style.
  const pronouns = all.filter((point) => PRONOUN.test(point.text));
  add({ id: 'pronouns', group: 'STYLE', title: 'No "I" or "we" in points', max: 5, points: all.length ? share(all.length - pronouns.length, all.length, 5) : 5,
    issues: pronouns.map((point) => ({ path: point.path, excerpt: short(point.text), fix: 'Drop "I", "my" or "we": start with the verb.' })) });
  // A point that opens with what the person did may still mention others passively ("two were promoted").
  const passive = all.filter((point) => PASSIVE.test(point.text) && !isStrong(firstWord(point.text)));
  add({ id: 'passive', group: 'STYLE', title: 'Active voice', max: 4, points: all.length ? share(all.length - passive.length, all.length, 4) : 4,
    issues: passive.map((point) => ({ path: point.path, excerpt: short(point.text), fix: 'Say who did it: "Built X", not "X was built".' })) });
  const today = now.getUTCFullYear() * 12 + now.getUTCMonth();
  const dateIssues: Draft[] = (resume.work ?? []).flatMap((job, index) => {
    const start = month(job.startDate), end = month(job.endDate);
    if (start === null) return [{ path: `work.${index}.startDate`, excerpt: job.name ?? job.position, fix: 'Add when this role started (month and year).' }];
    if (end !== null && end < start) return [{ path: `work.${index}.endDate`, excerpt: job.name ?? job.position, fix: 'The end date is before the start date.' }];
    if (start > today + 1) return [{ path: `work.${index}.startDate`, excerpt: job.name ?? job.position, fix: 'The start date is in the future.' }];
    return [];
  });
  add({ id: 'dates', group: 'STYLE', title: 'Dates that make sense', max: 5, points: (resume.work ?? []).length ? 5 - dateIssues.length * 2 : 5, issues: dateIssues });
  const basics = resume.basics ?? {};
  const contact: Draft[] = [
    ...(!basics.name?.trim() ? [{ path: 'basics.name', fix: 'Add your full name.' }] : []),
    ...(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(basics.email ?? '') ? [{ path: 'basics.email', fix: 'Add an email address recruiters can reply to.' }] : []),
    ...(!basics.phone?.trim() ? [{ path: 'basics.phone', fix: 'Add a phone number.' }] : []),
    ...(!basics.location?.city && !basics.location?.countryCode ? [{ path: 'basics.location', fix: 'Add your city and country: many employers filter by location.' }] : []),
    ...(!(basics.profiles ?? []).some((profile) => profile.url) && !basics.url ? [{ path: 'basics.profiles', fix: 'Add a LinkedIn, GitHub or portfolio link.' }] : []),
  ];
  const outdated = OUTDATED.test(basics.summary ?? '') ? [{ path: 'basics.summary', excerpt: short(basics.summary!), fix: 'Drop "Objective" and "References available on request": write what you offer instead.' }] : [];
  add({ id: 'contact', group: 'STYLE', title: 'Contact details', max: 6, points: 6 - contact.length * 1.5 - outdated.length * 2, issues: [...contact, ...outdated] });

  // Sections.
  const summaryWords = words(basics.summary ?? '').length;
  add({ id: 'summary', group: 'SECTIONS', title: 'A short summary', max: 4, points: summaryWords >= 15 && summaryWords <= 80 ? 4 : summaryWords ? 2 : 0,
    issues: summaryWords >= 15 && summaryWords <= 80 ? [] : [{ path: 'basics.summary',
      fix: summaryWords ? `Keep it to 2 or 3 sentences, 15 to 80 words (now ${summaryWords}).` : 'Add 2 or 3 sentences: what you do, your strongest skills, and what you want next.' }] });
  const hasWork = (resume.work ?? []).length > 0, hasProjects = (resume.projects ?? []).length > 0;
  add({ id: 'experience', group: 'SECTIONS', title: level === 'ENTRY' ? 'Experience or projects' : 'Experience', max: 4,
    points: hasWork ? 4 : level === 'ENTRY' && hasProjects ? 4 : 0,
    issues: hasWork || (level === 'ENTRY' && hasProjects) ? [] : [{ path: level === 'ENTRY' ? 'projects' : 'work', fix: level === 'ENTRY' ? 'Add your experience, or projects you built.' : 'Add your work experience.' }] });
  add({ id: 'education', group: 'SECTIONS', title: 'Education', max: 3, points: (resume.education ?? []).length ? 3 : level === 'SENIOR' ? 2 : 0,
    issues: (resume.education ?? []).length ? [] : [{ path: 'education', fix: 'Add your education, or a course or certificate.' }] });
  const skillCount = (resume.skills ?? []).reduce((sum, group) => sum + (group.keywords?.length ?? 0) + (group.name ? 1 : 0), 0);
  add({ id: 'skills', group: 'SECTIONS', title: 'Skills listed', max: 3, points: skillCount >= 5 ? 3 : skillCount ? 1.5 : 0,
    issues: skillCount >= 5 ? [] : [{ path: 'skills', fix: 'List at least 5 skills or tools you use, so job filters find you.' }] });

  // Soft skills, from what was done.
  const shown = SOFT.filter((soft) => all.some((point) => soft.shown.test(point.text)) || (soft.name === 'communication' && /\bblog|talks?\b/i.test(basics.summary ?? '')));
  add({ id: 'soft-skills', group: 'SOFT_SKILLS', title: 'Soft skills shown, not listed', max: 10, points: shown.length * 2.5,
    issues: SOFT.filter((soft) => !shown.includes(soft)).map((soft) => ({ path: 'work.0.highlights', excerpt: soft.name, fix: soft.fix })) });

  const groups = Object.fromEntries((['IMPACT', 'BREVITY', 'STYLE', 'SECTIONS', 'SOFT_SKILLS'] as const).map((group) => {
    const own = checks.filter((check) => check.group === group);
    return [group, { points: round(own.reduce((sum, check) => sum + check.points, 0)), max: own.reduce((sum, check) => sum + check.max, 0) }];
  })) as CvCheck['groups'];
  return { score: Math.round(checks.reduce((sum, check) => sum + check.points, 0)), level, levelReason: reason, groups, checks };
}

/** All the words of the resume a recruiter would read, for length and keyword checks. */
export function resumeText(resume: Resume): string {
  const b = resume.basics ?? {};
  return [b.name, b.label, b.summary,
    ...(resume.work ?? []).flatMap((job) => [job.position, job.name, job.summary, ...(job.highlights ?? [])]),
    ...(resume.projects ?? []).flatMap((project) => [project.name, project.summary, ...(project.highlights ?? []), ...(project.keywords ?? [])]),
    ...(resume.education ?? []).flatMap((school) => [school.studyType, school.area, school.institution, ...(school.courses ?? [])]),
    ...(resume.skills ?? []).flatMap((group) => [group.name, ...(group.keywords ?? [])]),
    ...(resume.certificates ?? []).map((certificate) => certificate.name),
  ].filter(Boolean).join('\n');
}
