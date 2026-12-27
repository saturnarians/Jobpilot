/**
 * Job-title vocabulary shared by search and scoring (docs/features/recommendations.md#words-and-titles).
 *
 * Two problems it solves, both found by the user simulation (docs/operations/simulated-users.md):
 *   - Words were matched literally: "finance" did not find "Financial Analyst". `stem` reduces both to "financ".
 *   - Titles were compared word by word: a "Node.js Developer" CV scored 0 on title against "Backend Engineer".
 *     `ROLE_GROUPS` lists titles that name the same kind of job.
 *
 * Deliberately small and readable: a light suffix stripper, not a full stemmer, and groups of common titles, not
 * an occupation taxonomy. Add a group when real users search for a title that finds too little (the admin page's
 * "zero matches" figure). Pure functions; no I/O.
 */

const SUFFIXES = ['ations', 'ation', 'ments', 'ment', 'ings', 'ing', 'ists', 'ist', 'ials', 'ial', 'ers', 'er', 'ies', 'ance', 'ence', 'es', 's', 'e'];
const MIN_STEM = 4;

/** Light stemming: strips common English endings while at least 4 letters remain. finance, financial → financ. */
export function stem(word: string): string {
  let current = word.toLowerCase();
  for (let changed = true; changed;) {
    changed = false;
    for (const suffix of SUFFIXES) {
      if (current.endsWith(suffix) && current.length - suffix.length >= MIN_STEM) {
        current = current.slice(0, -suffix.length) + (suffix === 'ies' ? 'y' : '');
        changed = true;
        break;
      }
    }
  }
  return current;
}

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9+#.]+/g, ' ').replace(/\s+/g, ' ').trim();
const stems = (value: string) => normalize(value).split(' ').filter(Boolean).map(stem);

/** Titles that name the same kind of job. Lower case, plain words. */
export const ROLE_GROUPS: Record<string, string[]> = {
  backend: ['backend', 'back end', 'backend engineer', 'backend developer', 'server side', 'api engineer', 'node.js developer', 'node developer',
    'python developer', 'java developer', 'go developer', 'golang developer', 'php developer', 'ruby developer', 'software engineer', 'software developer'],
  frontend: ['frontend', 'front end', 'frontend engineer', 'frontend developer', 'ui engineer', 'ui developer', 'web developer', 'react engineer', 'react developer',
    'javascript developer', 'vue developer', 'angular developer'],
  fullstack: ['full stack', 'fullstack', 'full stack engineer', 'full stack developer'],
  mobile: ['mobile', 'mobile engineer', 'mobile developer', 'ios engineer', 'ios developer', 'android engineer', 'android developer', 'react native developer', 'flutter developer'],
  data: ['data', 'data analyst', 'data scientist', 'data engineer', 'analytics engineer', 'business intelligence', 'bi analyst', 'machine learning engineer', 'ml engineer'],
  infrastructure: ['devops', 'devops engineer', 'site reliability engineer', 'sre', 'platform engineer', 'infrastructure engineer', 'cloud engineer', 'systems engineer'],
  design: ['designer', 'product designer', 'ux designer', 'ui designer', 'ux researcher', 'interaction designer', 'visual designer'],
  product: ['product manager', 'product owner', 'technical product manager', 'product lead'],
  qa: ['qa', 'qa engineer', 'qa tester', 'qa analyst', 'quality assurance', 'test engineer', 'test automation engineer', 'sdet', 'software tester'],
  support: ['support', 'customer support', 'support engineer', 'support specialist', 'customer success', 'technical support', 'help desk'],
  finance: ['finance', 'financial analyst', 'finance analyst', 'accountant', 'fp&a', 'financial controller', 'bookkeeper'],
  marketing: ['marketing', 'marketer', 'growth marketer', 'content marketer', 'digital marketer', 'seo specialist', 'marketing manager'],
  // AI engineering: building with models (LLMs, ML), distinct from analysing data. ML titles stay in `data` too.
  ai: ['ai engineer', 'ai developer', 'ai ml engineer', 'applied ai engineer', 'llm engineer', 'genai engineer', 'generative ai engineer',
    'machine learning engineer', 'ml engineer', 'nlp engineer', 'ai research engineer'],
  embedded: ['embedded', 'firmware', 'embedded engineer', 'firmware engineer', 'embedded software engineer', 'fpga engineer', 'hardware engineer'],
};

// Each group phrase as stems, for matching inside any title.
const GROUP_STEMS: Array<[string, string[][]]> = Object.entries(ROLE_GROUPS).map(([group, phrases]) => [group, phrases.map(stems)]);

const containsRun = (haystack: string[], needle: string[]) => {
  if (!needle.length || needle.length > haystack.length) return false;
  outer: for (let start = 0; start <= haystack.length - needle.length; start++) {
    for (let offset = 0; offset < needle.length; offset++) if (haystack[start + offset] !== needle[offset]) continue outer;
    return true;
  }
  return false;
};

/** The groups a title (or a search) belongs to: "Senior Node.js Developer" → {backend}. */
export function roleGroups(title: string): Set<string> {
  const words = stems(title);
  const found = new Set<string>();
  for (const [group, phrases] of GROUP_STEMS) if (phrases.some((phrase) => containsRun(words, phrase))) found.add(group);
  return found;
}

/**
 * Extra words to look for in job titles, for a search: the stem of each word, plus the other titles in the
 * search's role groups. Terms shorter than 4 letters are left out (as a substring "pm" or "ux" would match inside
 * other words). Capped, so one search never becomes an unbounded SQL OR.
 */
export function titleSearchTerms(query: string, limit = 24): string[] {
  const phrase = normalize(query);
  if (!phrase) return [];
  const terms = new Set<string>();
  const wordStems = phrase.split(' ').map(stem);
  terms.add(wordStems.join(' '));
  for (const group of roleGroups(phrase)) for (const title of ROLE_GROUPS[group]) terms.add(normalize(title));
  return [...terms].filter((term) => term.length >= 4 && term !== phrase).slice(0, limit);
}

/**
 * How well a target title (from a CV or a search) matches a job title, 0-1: word overlap on stems, and 0.8 when
 * both name the same kind of job (a group above) even with different words.
 */
export function titleSimilarity(target: string, jobTitle: string, ignore: Set<string> = new Set()): number {
  const want = stems(target).filter((word) => word.length > 1 && !ignore.has(word));
  const have = new Set(stems(jobTitle).filter((word) => word.length > 1 && !ignore.has(word)));
  let score = 0;
  if (want.length && have.size) {
    const overlap = want.filter((word) => have.has(word)).length;
    score = overlap / Math.max(want.length, Math.min(have.size, want.length + 1));
  }
  const groups = roleGroups(target);
  if (score < 0.8 && groups.size && [...roleGroups(jobTitle)].some((group) => groups.has(group))) score = 0.8;
  return score;
}

/**
 * The same thing written differently: an abbreviation, a spelling, a product's two names. Unlike ROLE_GROUPS
 * (which are other job titles, matched in titles only), these are matched everywhere a search looks: title,
 * company and description. "k8s" finds a job that says "Kubernetes"; "Postgres" finds "PostgreSQL".
 *
 * Only true equivalents belong here, never related words ("React" is not "Vue"). Lower case, written the way
 * `normalize` leaves text: "Node.js" stays "node.js", "CI/CD" becomes "ci cd".
 */
export const TERM_GROUPS: string[][] = [
  ['javascript', 'js', 'ecmascript'],
  ['typescript', 'ts'],
  ['node.js', 'nodejs', 'node js'],
  ['react', 'react.js', 'reactjs'],
  ['next.js', 'nextjs'],
  ['vue', 'vue.js', 'vuejs'],
  ['postgresql', 'postgres'],
  ['kubernetes', 'k8s'],
  ['golang', 'go'],
  ['c#', 'csharp'],
  ['.net', 'dotnet'],
  ['ci cd', 'cicd', 'continuous integration'],
  ['amazon web services', 'aws'],
  ['google cloud', 'gcp'],
  ['machine learning', 'ml'],
  ['artificial intelligence', 'ai'],
  ['large language model', 'large language models', 'llm', 'llms'],
  ['generative ai', 'genai', 'gen ai'],
  ['natural language processing', 'nlp'],
  ['frontend', 'front end'],
  ['backend', 'back end'],
  ['full stack', 'fullstack'],
  ['devops', 'dev ops'],
  ['user experience', 'ux'],
  ['quality assurance', 'qa'],
  ['site reliability', 'sre'],
  // Names that contain a term above but mean something else: kept whole, never rewritten.
  ['react native'], ['vue native'], ['javascript engineer'], ['google cloud functions'], ['aws lambda'],
];

/**
 * Whether a variant is safe to look for as a substring. Plain words under 4 letters are not: "ai" is inside
 * "maintain", "go" inside "good", "aws" inside "laws". A short variant still *triggers* its group ("k8s" finds
 * "kubernetes"); it is just never searched for itself, unless a digit or symbol makes it distinctive (k8s, c#, .net).
 */
const searchable = (variant: string) => variant.length >= 4 || (variant.length >= 3 && /[^a-z]/.test(variant));

const TERM_INDEX = new Map<string, string[]>();
for (const group of TERM_GROUPS) for (const variant of group) TERM_INDEX.set(variant, group);
const LONGEST_VARIANT = Math.max(...TERM_GROUPS.flat().map((variant) => variant.split(' ').length));

/**
 * The search rewritten with each other spelling of the terms in it: "k8s devops" → "kubernetes devops",
 * "k8s dev ops". Every variant must pass `searchable`, the search itself is never repeated, and the list is
 * capped so one search never becomes an unbounded SQL OR. Longest phrase first, so "machine learning"
 * is one term, not "machine" + "learning".
 */
export function searchSynonyms(query: string, limit = 12): string[] {
  const words = normalize(query).split(' ').filter(Boolean);
  const phrase = words.join(' ');
  const results = new Set<string>();
  for (let start = 0; start < words.length; start++) {
    for (let size = Math.min(LONGEST_VARIANT, words.length - start); size >= 1; size--) {
      const term = words.slice(start, start + size).join(' ');
      const group = TERM_INDEX.get(term);
      if (!group) continue;
      for (const variant of group) {
        if (variant === term || !searchable(variant)) continue;
        const rewritten = [...words.slice(0, start), variant, ...words.slice(start + size)].join(' ');
        // Skip what the search finds already: "react" finds "react.js". ("go developer" does not find "golang developer".)
        if (!rewritten.includes(phrase)) results.add(rewritten);
      }
      break;
    }
  }
  return [...results].filter((variant) => variant !== phrase).slice(0, limit);
}

/** Why a job came up for a search, shown on its card: the exact words found, and where. */
export interface WordMatch {
  term: string;
  field: 'title' | 'company' | 'description';
  /** SEARCH: the words as typed. SPELLING: another spelling (TERM_GROUPS). TITLE: another name for the job (ROLE_GROUPS). */
  via: 'SEARCH' | 'SPELLING' | 'TITLE';
}

/**
 * The first reason, in the order the search checks them: the words as typed, then other spellings, then other
 * job titles. Uses the same terms as the SQL in ApiPersistence.listJobs, so a listed job always has one.
 */
export function wordMatchReason(job: { title: string; company: string; description?: string | null }, query: string): WordMatch | null {
  const typed = query.trim().toLowerCase();
  if (!typed) return null;
  const fields = { title: job.title.toLowerCase(), company: job.company.toLowerCase(), description: (job.description ?? '').toLowerCase() };
  const found = (term: string, where: Array<keyof typeof fields>, via: WordMatch['via']): WordMatch | null => {
    const field = where.find((name) => fields[name].includes(term));
    return field ? { term, field, via } : null;
  };
  return found(typed, ['title', 'company', 'description'], 'SEARCH')
    ?? searchSynonyms(query).reduce<WordMatch | null>((match, term) => match ?? found(term, ['title', 'description'], 'SPELLING'), null)
    ?? titleSearchTerms(query).reduce<WordMatch | null>((match, term) => match ?? found(term, ['title'], 'TITLE'), null);
}
