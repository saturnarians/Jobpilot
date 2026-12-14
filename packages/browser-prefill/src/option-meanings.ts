/**
 * Forms word the same choice many ways: "Full-time", "Full time", "FULL_TIME"; "Remote", "Work from home";
 * "Nigeria", "NG", "Nigeria +234". pickOption uses this when no option reads exactly like the answer.
 *
 * It only says whether two texts mean the same thing; pickOption still takes an option only when exactly one fits.
 * Kept in step with jobpilotMeanings in apps/extension/fill-form.js (tests/option-meanings.test.ts runs both).
 *
 * Deliberately not equal: "Permanent" and "Full-time" (a permanent job can be part-time), "Contract" and "Part-time",
 * "Hybrid" and "Remote" (though "Hybrid (2 days in office)" is hybrid). A text that names two groups of one kind ("Full-time or contract") or negates one
 * ("Not remote", "Non-remote") means nothing here.
 */

/** Kind of choice → group → phrases (already normalized: lower case, letters and digits, single spaces). */
export const MEANING_GROUPS: Record<string, Record<string, string[]>> = {
  employment: {
    'full-time': ['full time', 'fulltime'],
    'part-time': ['part time', 'parttime'],
    contract: ['contract', 'contractor', 'contracting', 'freelance', 'freelancer', 'fixed term', 'temporary'],
    internship: ['internship', 'intern', 'trainee'],
  },
  workplace: {
    remote: ['remote', 'fully remote', 'remote first', '100 remote', 'work from home', 'wfh', 'home based', 'distributed'],
    hybrid: ['hybrid', 'partly remote', 'partially remote', 'part remote'],
    onsite: ['on site', 'onsite', 'in office', 'office based', 'in person', 'on premises'],
  },
  reach: {
    worldwide: ['worldwide', 'global', 'anywhere', 'any location', 'international'],
    local: ['local', 'local only', 'local candidates'],
  },
};

/** Names the built-in country list (Intl) does not give, as forms write them. */
export const COUNTRY_ALIASES: Record<string, string> = {
  usa: 'US', 'united states of america': 'US', america: 'US', 'u s a': 'US', 'u s': 'US',
  uk: 'GB', 'great britain': 'GB', britain: 'GB', 'united kingdom of great britain and northern ireland': 'GB',
  uae: 'AE', holland: 'NL', 'the netherlands': 'NL', 'czech republic': 'CZ', turkey: 'TR', 'ivory coast': 'CI',
  'cote d ivoire': 'CI', 'korea republic of': 'KR', 'republic of korea': 'KR', 'russian federation': 'RU', 'viet nam': 'VN',
  'democratic republic of the congo': 'CD', 'dr congo': 'CD', 'republic of the congo': 'CG', 'iran islamic republic of': 'IR',
  'syrian arab republic': 'SY', 'lao people s democratic republic': 'LA', 'tanzania united republic of': 'TZ',
  'united republic of tanzania': 'TZ', 'bolivia plurinational state of': 'BO', 'venezuela bolivarian republic of': 'VE',
  macedonia: 'MK', burma: 'MM', myanmar: 'MM', swaziland: 'SZ', 'cabo verde': 'CV', palestine: 'PS', 'hong kong': 'HK',
  macau: 'MO', macao: 'MO', 'federal republic of nigeria': 'NG',
};

/** Lower case, accents dropped, anything but letters and digits made a space, dialling code ("+234") removed. */
export function meaningText(text: string): string {
  return String(text ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s\+\d[\d -]*$/, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const PHRASES = Object.entries(MEANING_GROUPS)
  .flatMap(([kind, groups]) => Object.entries(groups).flatMap(([group, phrases]) => phrases.map((phrase) => ({ kind, group, phrase }))))
  .sort((a, b) => b.phrase.length - a.phrase.length);

/** Kind → group for each kind the text names exactly one group of ("Remote, full-time" → workplace remote, employment full-time). */
export function meaningsOf(text: string): Map<string, string> {
  let rest = ` ${meaningText(text)} `;
  if (/ (no|not|non) /.test(rest)) return new Map();
  const found = new Map<string, Set<string>>();
  // Longest phrases first, each used up once found, so "partially remote" is hybrid and not also remote.
  for (const { kind, group, phrase } of PHRASES) {
    if (!rest.includes(` ${phrase} `)) continue;
    rest = rest.split(` ${phrase} `).join(' # ');
    found.set(kind, (found.get(kind) ?? new Set()).add(group));
  }
  // Hybrid is a mix by definition: "Hybrid (2 days in office)" is hybrid, not hybrid-or-on-site.
  const workplace = found.get('workplace');
  if (workplace?.has('hybrid')) found.set('workplace', new Set(['hybrid']));
  return new Map([...found].filter(([, groups]) => groups.size === 1).map(([kind, groups]) => [kind, [...groups][0]!]));
}

let countryIndex: Map<string, string> | null = null;
/** ISO country code a text names ("Nigeria", "NG", "Nigeria +234", "Federal Republic of Nigeria"), or null. */
export function countryOf(text: string): string | null {
  const raw = String(text ?? '').trim().replace(/\s\+\d[\d -]*$/, '');
  const index = countryIndex ?? buildCountryIndex();
  // A bare two-letter code counts only in capitals: "no" is an answer, "NO" is Norway.
  if (/^[A-Z]{2}$/.test(raw)) return index.has(raw) ? raw : null;
  const key = meaningText(raw);
  return key.length > 2 ? index.get(key) ?? null : null;
}

function buildCountryIndex(): Map<string, string> {
  const index = new Map<string, string>();
  const names = new Intl.DisplayNames('en', { type: 'region' });
  for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
    const code = String.fromCharCode(a, b);
    let name: string | undefined;
    try { name = names.of(code); } catch { name = undefined; }
    // Unknown codes come back unchanged.
    if (!name || name === code) continue;
    index.set(code, code);
    index.set(meaningText(name), code);
    // "Myanmar (Burma)", "Congo - Kinshasa": the short form too.
    const short = meaningText(name.replace(/\s*[(-].*$/, ''));
    if (short && !index.has(short)) index.set(short, code);
  }
  for (const [alias, code] of Object.entries(COUNTRY_ALIASES)) index.set(alias, code);
  // "Congo" alone names two countries.
  index.delete('congo');
  countryIndex = index;
  return index;
}

/** True when the option means what the answer means: same country, or the same group for every kind both name. */
export function sameMeaning(option: string, answer: string): boolean {
  const country = countryOf(answer);
  if (country) return countryOf(option) === country;
  const want = meaningsOf(answer);
  if (!want.size) return false;
  const have = meaningsOf(option);
  const shared = [...want.keys()].filter((kind) => have.has(kind));
  return shared.length > 0 && shared.every((kind) => have.get(kind) === want.get(kind));
}
