/**
 * Simulated users (docs/operations/simulated-users.md): how many matches would real people get?
 *
 * Builds a throwaway database with synthetic jobs and synthetic users (varied roles, CV detail, searches and
 * minimum scores), runs JobPilot's real scoring pass for each user, and prints the same "matches per user" report
 * the admin page shows. Rules scoring only, so it costs nothing and needs no API key or network.
 *
 *   node --experimental-strip-types scripts/sim/simulate-users.ts [--users 300] [--jobs 3000] [--seed 42] [--json] [--keep]
 *
 * It never touches your real database: it always creates a new one in a temporary folder (--keep prints its path
 * so you can look at it with `JOBPILOT_DB_PATH=… pnpm admin matches`).
 *
 * What it can tell you: whether thresholds, search filters and CV detail leave typical users with too few or too
 * many matches, and who ends up with none. What it cannot: real behaviour (who comes back, who applies) or how
 * real job feeds look; the jobs here are generated from simple templates.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { SqliteStore } from '../../packages/persistence/src/sqlite-store.ts';
import { ApiPersistence } from '../../packages/persistence/src/api-persistence.ts';
import { AuthService } from '../../packages/identity/src/auth-service.ts';
import { ResumeService } from '../../packages/resume/src/resume-service.ts';
import { ScoringService } from '../../packages/scoring/src/scoring-service.ts';
import { MatchStatsService, summarize } from '../../packages/observability/src/matches.ts';
import { MatchCoach } from '../../packages/scoring/src/match-coach.ts';

const { values } = parseArgs({ options: {
  users: { type: 'string', default: '300' }, jobs: { type: 'string', default: '3000' }, seed: { type: 'string', default: '42' },
  json: { type: 'boolean', default: false }, keep: { type: 'boolean', default: false },
} });
const USERS = Number(values.users), JOBS = Number(values.jobs), SEED = Number(values.seed);
for (const [name, value, max] of [['--users', USERS, 5000], ['--jobs', JOBS, 50000]] as const) {
  if (!Number.isInteger(value) || value < 1 || value > max) { console.error(`${name} must be a whole number from 1 to ${max}.`); process.exit(2); }
}

// Same seed, same world: runs are repeatable, so a change in the result comes from a change in JobPilot.
let state = SEED >>> 0;
const random = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)];
const some = <T>(items: readonly T[], count: number) => [...items].sort(() => random() - 0.5).slice(0, count);
const weighted = <T>(items: ReadonlyArray<[T, number]>) => { let roll = random() * items.reduce((sum, [, w]) => sum + w, 0); for (const [item, w] of items) if ((roll -= w) < 0) return item; return items[0][0]; };

// Role families: title words a search would use, and the skills postings ask for. Weights = share of jobs.
const FAMILIES = [
  { name: 'backend', titles: ['Backend Engineer', 'Software Engineer', 'Node.js Developer'], query: 'backend', jobs: 18, skills: ['TypeScript', 'Node.js', 'PostgreSQL', 'Redis', 'Docker', 'Kafka', 'Go', 'AWS', 'GraphQL', 'REST'] },
  { name: 'frontend', titles: ['Frontend Developer', 'React Engineer', 'UI Engineer'], query: 'frontend', jobs: 15, skills: ['React', 'TypeScript', 'Next.js', 'CSS', 'Accessibility', 'Redux', 'Vite', 'Testing Library'] },
  { name: 'data', titles: ['Data Analyst', 'Data Scientist', 'Analytics Engineer'], query: 'data', jobs: 12, skills: ['SQL', 'Python', 'dbt', 'Looker', 'Pandas', 'Statistics', 'Airflow', 'BigQuery'] },
  { name: 'devops', titles: ['DevOps Engineer', 'Site Reliability Engineer', 'Platform Engineer'], query: 'engineer', jobs: 10, skills: ['Kubernetes', 'Terraform', 'AWS', 'Prometheus', 'Linux', 'Docker', 'CI/CD', 'Ansible'] },
  { name: 'mobile', titles: ['Mobile Developer', 'iOS Engineer', 'Android Engineer'], query: 'mobile', jobs: 8, skills: ['Swift', 'Kotlin', 'React Native', 'Flutter', 'Firebase', 'App Store'] },
  { name: 'design', titles: ['Product Designer', 'UX Designer'], query: 'designer', jobs: 7, skills: ['Figma', 'Prototyping', 'User Research', 'Design Systems', 'Accessibility'] },
  { name: 'product', titles: ['Product Manager', 'Product Owner'], query: 'product', jobs: 7, skills: ['Roadmapping', 'Analytics', 'Stakeholder Management', 'Agile', 'SQL'] },
  { name: 'qa', titles: ['QA Engineer', 'Test Automation Engineer'], query: 'qa', jobs: 5, skills: ['Playwright', 'Cypress', 'Selenium', 'Test Planning', 'API Testing'] },
  { name: 'support', titles: ['Customer Support Specialist', 'Support Engineer'], query: 'support', jobs: 6, skills: ['Zendesk', 'Troubleshooting', 'SQL', 'Written Communication'] },
  { name: 'finance', titles: ['Financial Analyst', 'Accountant'], query: 'finance', jobs: 6, skills: ['Excel', 'IFRS', 'Financial Modelling', 'Reconciliation', 'Budgeting'] },
  { name: 'marketing', titles: ['Growth Marketer', 'Content Marketer'], query: 'marketing', jobs: 6, skills: ['SEO', 'Copywriting', 'Google Analytics', 'Email Marketing', 'HubSpot'] },
  // Few postings: people in a niche the job sources barely cover. They show what "zero matches" looks like.
  { name: 'niche', titles: ['Embedded Firmware Engineer', 'FPGA Engineer'], query: 'firmware', jobs: 0.5, skills: ['C', 'RTOS', 'Verilog', 'ARM Cortex', 'Embedded Linux'] },
] as const;
const LEVELS = ['Junior', '', '', 'Senior', 'Senior', 'Staff', 'Lead'];
const PLACES: Array<[string, string]> = [['Remote', 'REMOTE'], ['Remote', 'REMOTE'], ['Lagos, Nigeria', 'HYBRID'], ['London, UK', 'HYBRID'], ['Berlin, Germany', 'ONSITE'], ['Nairobi, Kenya', 'REMOTE'], ['New York, US', 'ONSITE']];
const COMPANIES = ['Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli', 'Paystack', 'Flutterwave', 'Moniepoint', 'Andela', 'Kuda', 'Wise', 'Monzo'];
const FILLER = 'You will work with a friendly team, own your work end to end and write things down.';

// Who the users are. CV detail matters most: JobPilot can only match what it knows about you.
const PROFILES = [['rich', 45], ['thin', 35], ['empty', 10], ['career-switch', 10]] as const;
const SEARCHES = [['role only', 45], ['role + remote', 25], ['role + city', 15], ['none', 15]] as const;
const MIN_SCORES = [[5, 10], [6, 20], [7, 50], [8, 15], [9, 5]] as const;

const dir = mkdtempSync(join(tmpdir(), 'jobpilot-sim-'));
const store = new SqliteStore(join(dir, 'sim.sqlite'));
const started = Date.now();
const now = new Date().toISOString();

// ---- Jobs ---------------------------------------------------------------------------------------------------------
await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at)
  VALUES ('sim','Simulated jobs','https://feed.example/jobs','Generated locally','Simulation','["feed.example"]',1,$1,$1)`, [now]);
await store.transaction(async (tx) => {
  for (let i = 0; i < JOBS; i++) {
    const family = weighted(FAMILIES.map((f) => [f, f.jobs] as [typeof f, number]));
    const title = `${pick(LEVELS)} ${pick(family.titles)}`.trim();
    const [location, mode] = pick(PLACES);
    const company = pick(COMPANIES);
    // Postings ask for 3-6 of the family's skills and sometimes one from elsewhere.
    const skills = [...some(family.skills, 3 + Math.floor(random() * 4)), ...(random() < 0.3 ? [pick(pick(FAMILIES).skills)] : [])];
    const posted = new Date(Date.now() - Math.floor(random() * 30) * 86_400_000).toISOString();
    await tx.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank,active)
      VALUES ($1,'sim',$1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$9,$1,$1,0,1)`,
      [`sim-${i}-${family.name}`, title, company, location, mode, `${title} at ${company}. You will use ${skills.join(', ')}. ${FILLER}`,
        `https://jobs.example/apply/${i}`, `https://jobs.example/${i}`, posted]);
  }
});

// ---- Users --------------------------------------------------------------------------------------------------------
const auth = new AuthService(store);
const resumes = new ResumeService(store);
const scoring = new ScoringService(store, { persistence: new ApiPersistence(store), resumes, generation: null, aiPerUserPerDay: 0 });
interface SimUser { userId: string; tenantId: string; family: string; profile: string; search: string; minScore: number | null }
const people: SimUser[] = [];
for (let i = 0; i < USERS; i++) {
  // Users follow demand roughly, but niche people sign up more than the jobs would suggest.
  const family = weighted(FAMILIES.map((f) => [f, f.name === 'niche' ? 4 : f.jobs] as [typeof f, number]));
  const profile = weighted(PROFILES.map(([name, w]) => [name, w] as [string, number]));
  const searchKind = weighted(SEARCHES.map(([name, w]) => [name, w] as [string, number]));
  const { userId } = await auth.register(`sim-${i}@sim.example`, `simulated password ${i} long enough`);
  const tenantId = (await store.queryOne<{ tenantId: string }>('SELECT tenant_id AS "tenantId" FROM users WHERE id = $1', [userId]))!.tenantId;

  // A career switcher's CV is about their old job; their search is for the new one.
  const cvFamily = profile === 'career-switch' ? pick(FAMILIES.filter((f) => f.name !== family.name)) : family;
  if (profile !== 'empty') {
    const skills = profile === 'thin' ? some(cvFamily.skills, 2) : some(cvFamily.skills, Math.min(cvFamily.skills.length, 5 + Math.floor(random() * 4)));
    const title = pick(cvFamily.titles);
    await resumes.put(userId, tenantId, {
      basics: { name: `Sim User ${i}`, label: title, email: `sim-${i}@sim.example`, summary: profile === 'thin' ? '' : `${title} with ${2 + Math.floor(random() * 8)} years of experience.` },
      work: profile === 'thin' ? [] : [{ name: pick(COMPANIES), position: title, summary: `Worked with ${skills.slice(0, 3).join(', ')}.` }],
      skills: [{ name: skills[0], keywords: skills.slice(1) }],
    });
  }
  let minScore: number | null = null;
  if (searchKind !== 'none') {
    minScore = weighted(MIN_SCORES.map(([score, w]) => [score, w] as [number, number]));
    await scoring.createSearch(userId, tenantId, {
      name: 'My search', query: family.query, minScore,
      ...(searchKind === 'role + remote' ? { workMode: 'REMOTE' } : {}),
      ...(searchKind === 'role + city' ? { location: pick(['Lagos', 'London', 'Berlin', 'New York']) } : {}),
    });
  }
  people.push({ userId, tenantId, family: family.name, profile, search: searchKind, minScore });
}

// ---- One scoring pass each, exactly as the worker runs it --------------------------------------------------------
for (const person of people) if (person.search !== 'none') await scoring.runPass(person.userId, person.tenantId);

// ---- Report -------------------------------------------------------------------------------------------------------
const report = await new MatchStatsService(store).report(7);
const queued = await store.query<{ userId: string; jobId: string }>(`SELECT user_id AS "userId", job_id AS "jobId" FROM application_queue`);
const counts = new Map<string, number>();
for (const row of queued) counts.set(row.userId, (counts.get(row.userId) ?? 0) + 1);
// Precision: share of matches in the field the user is searching for (job ids end in their family). A change that
// adds matches by loosening scoring shows up here as a drop.
const familyOf = new Map(people.map((person) => [person.userId, person.family]));
const onTarget = queued.filter((row) => row.jobId.endsWith(`-${familyOf.get(row.userId)}`)).length;
// What the dashboard would tell each searching user who got nothing (docs/features/recommendations.md#no-matches).
const reasons: Record<string, number> = {};
for (const person of people) {
  if (person.search === 'none' || (counts.get(person.userId) ?? 0) > 0) continue;
  const why = await scoring.whyNoMatches(person.userId, person.tenantId);
  const key = why?.reason ?? 'NOT_EXPLAINED';
  reasons[key] = (reasons[key] ?? 0) + 1;
}
const precision = queued.length ? Math.round((onTarget / queued.length) * 1000) / 1000 : null;
const breakdown = (key: 'profile' | 'family' | 'search' | 'minScore') => {
  const groups = new Map<string, number[]>();
  for (const person of people) {
    if (person.search === 'none') continue;
    const label = String(person[key]);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)!.push(counts.get(person.userId) ?? 0);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([group, values]) => {
    const summary = summarize(values);
    return { group, users: values.length, median: summary.median, zero: summary.zero, zeroShare: summary.zeroShare };
  });
};
// Match coach (docs/features/match-coach.md): offer suggestions, then the best case: every user presses Apply.
const coach = new MatchCoach(store, scoring, new ApiPersistence(store));
const sweep = await coach.sweep(USERS);
const suggestionKinds: Record<string, number> = {};
for (const person of people) {
  const suggestion = await coach.pending(person.userId, person.tenantId);
  if (!suggestion) continue;
  suggestionKinds[suggestion.kind] = (suggestionKinds[suggestion.kind] ?? 0) + 1;
  await coach.accept(person.userId, person.tenantId, suggestion.id);
  await scoring.runPass(person.userId, person.tenantId);
}
const queuedAfter = await store.query<{ userId: string; jobId: string }>(`SELECT user_id AS "userId", job_id AS "jobId" FROM application_queue`);
const countsAfter = new Map<string, number>();
for (const row of queuedAfter) countsAfter.set(row.userId, (countsAfter.get(row.userId) ?? 0) + 1);
const afterSummary = summarize(people.filter((person) => person.search !== 'none').map((person) => countsAfter.get(person.userId) ?? 0));
const coachResult = { offered: sweep.offered, kinds: suggestionKinds, ifAllAccepted: { median: afterSummary.median, zero: afterSummary.zero, zeroShare: afterSummary.zeroShare,
  precision: queuedAfter.length ? Math.round((queuedAfter.filter((row) => row.jobId.endsWith(`-${familyOf.get(row.userId)}`)).length / queuedAfter.length) * 1000) / 1000 : null } };

const result = { seed: SEED, jobs: JOBS, users: USERS, seconds: Math.round((Date.now() - started) / 100) / 10, report, precision, zeroReasons: reasons, coach: coachResult,
  byProfile: breakdown('profile'), bySearch: breakdown('search'), byMinScore: breakdown('minScore'), byRole: breakdown('family') };
store.close();
if (!values.keep) rmSync(dir, { recursive: true, force: true });

if (values.json) console.log(JSON.stringify(result, null, 2));
else {
  const pct = (value: number | null) => (value === null ? '-' : `${Math.round(value * 100)}%`);
  const table = (title: string, rows: typeof result.byProfile) => [title, ...rows.map((row) =>
    `  ${row.group.padEnd(14)} ${String(row.users).padStart(4)} users · median ${String(row.median).padStart(5)} · zero ${String(row.zero).padStart(3)} (${pct(row.zeroShare)})`)].join('\n');
  console.log([
    `Simulated ${USERS} users against ${JOBS} jobs (seed ${SEED}) in ${result.seconds} s. Rules scoring only.`,
    '',
    `${report.searching} searching, ${report.notSearching} with no saved search (they get nothing).`,
    `Matches per searching user: median ${report.median}, average ${report.average}, 90% get ${report.p90} or fewer.`,
    `Zero matches: ${report.zero} users (${pct(report.zeroShare)}).`,
    `Precision: ${pct(precision)} of matches are in the field the user searched for.`,
    `Told why on their dashboard: ${Object.entries(reasons).map(([reason, n]) => `${reason} ${n}`).join(' · ') || 'nobody had zero'}`,
    `Match coach offered ${coachResult.offered} suggestions (${Object.entries(coachResult.kinds).map(([kind, n]) => `${kind} ${n}`).join(', ') || 'none'}). If every user pressed Apply: zero matches ${coachResult.ifAllAccepted.zero} (${pct(coachResult.ifAllAccepted.zeroShare)}), precision ${pct(coachResult.ifAllAccepted.precision)}.`,
    `Spread: ${report.distribution.map((bucket) => `${bucket.range}: ${bucket.users}`).join(' · ')}`,
    '',
    table('By CV detail', result.byProfile), '', table('By search', result.bySearch), '', table('By minimum score (out of 10)', result.byMinScore), '', table('By role', result.byRole),
    values.keep ? `\nDatabase kept: ${join(dir, 'sim.sqlite')}\n  JOBPILOT_DB_PATH=${join(dir, 'sim.sqlite')} pnpm admin matches` : '',
  ].join('\n'));
}
