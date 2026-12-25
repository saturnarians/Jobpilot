/**
 * Where a job is, and whether that suits someone (docs/features/location-matching.md). Fixed rules and a place list
 * (GeoNames, places-data.json), no AI: the same text always gives the same answer.
 *
 * Employers write locations freely ("Austin, TX", "Remote - US", "Lagos, Lagos", "EMEA"), so the text is split into
 * parts and read from the right, where the wider place usually stands: "TX" gives Austin its state and country.
 */
import { readFileSync } from 'node:fs';

/** An ISO country code and, when known, the GeoNames code of its state or region. */
export interface Place { country: string; state?: string; /** From a region such as EMEA, not a named country. */ broad?: true }
export interface JobPlaces { worldwide: boolean; places: Place[] }
/** YES: open to one of the wanted places. UNCLEAR: the posting does not say enough. NO: somewhere else. */
export type PlaceMatch = 'YES' | 'UNCLEAR' | 'NO';

const DATA = JSON.parse(readFileSync(new URL('./places-data.json', import.meta.url), 'utf8')) as
  { countries: Record<string, [name: string, continent: string]>; states: string[]; cities: string[] };

const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[.'’]/g, '').replace(/\s+/g, ' ').trim();

const COUNTRY = new Map<string, string>();
for (const [code, [name]] of Object.entries(DATA.countries)) COUNTRY.set(plain(name), code);
for (const [code, names] of Object.entries({
  US: 'us,usa,united states of america,america,u s,u s a,stateside', GB: 'uk,great britain,britain,england,scotland,wales,northern ireland,u k',
  AE: 'uae,emirates', CZ: 'czech republic', TR: 'turkey,turkiye', NL: 'holland,netherlands,the netherlands,nederland', DE: 'deutschland', AT: 'osterreich', CH: 'schweiz,suisse', ES: 'espana', IT: 'italia', BR: 'brasil', PL: 'polska', KR: 'korea,republic of korea', CI: 'cote divoire,ivory coast',
  CD: 'drc,congo-kinshasa', CV: 'cape verde', MK: 'macedonia', RU: 'russian federation', VN: 'viet nam', SZ: 'swaziland', HK: 'hong kong sar', TW: 'taiwan roc',
  GM: 'the gambia', PS: 'palestine', MM: 'burma', BA: 'bosnia', TT: 'trinidad',
})) for (const name of names.split(',')) COUNTRY.set(name, code);

const continent = (...codes: string[]) => Object.entries(DATA.countries).filter(([, [, at]]) => codes.includes(at)).map(([code]) => code);
const list = (codes: string) => codes.split(' ');
const MIDDLE_EAST = list('AE BH CY EG IL IQ IR JO KW LB OM PS QA SA SY TR YE');
const EU = list('AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE');
const LATAM = [...continent('SA'), ...list('MX GT HN SV NI CR PA CU DO PR')];
const REGION = new Map<string, string[]>(Object.entries({
  africa: continent('AF'), 'sub-saharan africa': continent('AF'), europe: continent('EU'), asia: continent('AS'), oceania: continent('OC'), anz: ['AU', 'NZ'],
  'west africa': list('BJ BF CV CI GM GH GN GW LR ML MR NE NG SN SL TG'), 'east africa': list('BI DJ ER ET KE RW SO SS TZ UG'),
  emea: [...continent('EU', 'AF'), ...MIDDLE_EAST], 'middle east': MIDDLE_EAST, mena: [...MIDDLE_EAST, ...list('DZ LY MA TN SD')],
  eu: EU, 'european union': EU, eea: [...EU, 'NO', 'IS', 'LI'], dach: ['DE', 'AT', 'CH'], nordics: list('SE NO DK FI IS'), benelux: ['BE', 'NL', 'LU'],
  apac: continent('AS', 'OC'), 'asia pacific': continent('AS', 'OC'), 'asia-pacific': continent('AS', 'OC'), 'southeast asia': list('BN KH ID LA MY MM PH SG TH TL VN'),
  latam: LATAM, 'latin america': LATAM, 'south america': continent('SA'), 'north america': ['US', 'CA', 'MX'], americas: continent('NA', 'SA'), amer: continent('NA', 'SA'), namer: ['US', 'CA', 'MX'],
}));
const WORLDWIDE = new Set(['worldwide', 'world wide', 'anywhere', 'anywhere in the world', 'global', 'globally', 'international']);

const US_STATES = Object.fromEntries(('AL Alabama,AK Alaska,AZ Arizona,AR Arkansas,CA California,CO Colorado,CT Connecticut,DE Delaware,FL Florida,GA Georgia,HI Hawaii,ID Idaho,' +
  'IL Illinois,IN Indiana,IA Iowa,KS Kansas,KY Kentucky,LA Louisiana,ME Maine,MD Maryland,MA Massachusetts,MI Michigan,MN Minnesota,MS Mississippi,MO Missouri,MT Montana,' +
  'NE Nebraska,NV Nevada,NH New Hampshire,NJ New Jersey,NM New Mexico,NY New York,NC North Carolina,ND North Dakota,OH Ohio,OK Oklahoma,OR Oregon,PA Pennsylvania,RI Rhode Island,' +
  'SC South Carolina,SD South Dakota,TN Tennessee,TX Texas,UT Utah,VT Vermont,VA Virginia,WA Washington,WV West Virginia,WI Wisconsin,WY Wyoming,DC District of Columbia')
  .split(',').map((item) => [item.slice(0, 2), item.slice(3)]));

const STATE = new Map<string, Place[]>();
const CITY = new Map<string, Place[]>();
const put = (map: Map<string, Place[]>, name: string, place: Place) => {
  const have = map.get(name);
  if (!have) map.set(name, [place]);
  else if (!have.some((other) => other.country === place.country && other.state === place.state)) have.push(place);
};
const STATE_SUFFIX = / (?:state|province|region|governorate|county|oblast|voivodeship|prefecture|district)$/;
// Of two states with one name, the US one is meant more often ("Florida" is also in Uruguay).
for (const row of [...DATA.states].sort((a, b) => Number(b.startsWith('US|')) - Number(a.startsWith('US|')))) {
  const [country, state, name] = row.split('|') as [string, string, string];
  put(STATE, plain(name), { country, state });
  if (STATE_SUFFIX.test(plain(name))) put(STATE, plain(name).replace(STATE_SUFFIX, ''), { country, state });
}
/** Cities known well enough to be meant when nothing else in the text points to them; the list is biggest first. */
const BIG = new Set<Place>();
DATA.cities.forEach((row, rank) => {
  const [country, state, ...names] = row.split('|') as [string, string, ...string[]];
  const place = { country, state };
  for (const name of names) put(CITY, plain(name), place);
  if (rank < 1_500) BIG.add(place);
});
/** Names people write that GeoNames lists under another one. The biggest place of that name comes first. */
for (const [name, city] of Object.entries({
  bangalore: 'bengaluru', 'new york': 'new york city', nyc: 'new york city', sf: 'san francisco', 'san francisco bay area': 'san francisco', 'bay area': 'san francisco',
  'silicon valley': 'san francisco', 'washington dc': 'washington', 'washington d c': 'washington', gurgaon: 'gurugram', 'tel aviv-yafo': 'tel aviv', 'dc': 'washington',
  la: 'los angeles', cologne: 'koln', frankfurt: 'frankfurt am main', munchen: 'munich', nurnberg: 'nuremberg', halle: 'halle (saale)', 'ho chi minh': 'ho chi minh city', saigon: 'ho chi minh city', 'greater london': 'london', 'den haag': 'the hague', bombay: 'mumbai',
})) { const found = CITY.get(city); if (found) CITY.set(name, [...found, ...(CITY.get(name) ?? [])]); }

/** Words around a place that are not part of its name. */
const NOISE = /\b(?:remote(?:ly)?|hybrid|on-?site|in-?office|in-?person|offices?|hq|headquarters?|head office|metro(?:politan)?(?: area)?|greater|area|based|only|local|preferred|flexible|home-?based|work from home|wfh|within|in|or|and|the|city|full-?time|region|locations?|multiple|various|from|eligible|candidates?|friendly|first)\b/gi;

interface Hit { places: Place[]; worldwide?: true }
const inside = (options: Place[] | undefined, area: Place | null) => area && options?.find((place) => place.country === area.country && (!area.state || place.state === area.state));

/** One part of the text: a place inside `context` (what stands to its right), else one that contains `left`, else the best known. */
function readPart(raw: string, context: Place | null, left: string): Hit | null {
  const name = plain(raw);
  if (!name) return null;
  if (WORLDWIDE.has(name)) return { places: [], worldwide: true };
  // "CA" and "GA" are states only in capitals; a lone "in" or "or" is a word.
  const usState = US_STATES[raw.trim().replace(/\./g, '')];
  const states = usState && (!context || context.country === 'US') ? STATE.get(plain(usState))!.filter((place) => place.country === 'US') : STATE.get(name) ?? [];
  const cities = CITY.get(name) ?? [];
  const country = COUNTRY.get(name);
  // "Atlanta, Georgia, United States": inside the US, Georgia is the state. "Lebanon, United States" is a list of two.
  const narrower = inside(states, context) || (!country && inside(cities, context));
  if (narrower) return { places: [narrower] };
  const region = REGION.get(name);
  if (region && !country) return { places: region.map((at) => ({ country: at, broad: true })) };
  const big = cities.filter((place) => BIG.has(place));
  const options = [...(country ? [{ country }] : []), ...big, ...states, ...cities];
  // "Atlanta, Georgia" and "London, Ontario": the place on the left says which one is meant.
  const holdsLeft = left && options.find((place) => inside(CITY.get(left), place));
  // Beside an unrelated place only a country, a neighbour or a big city counts: "Epe, Gelderland" is not Epe in Nigeria.
  const best = holdsLeft || (context && !country ? options.find((place) => place.country === context.country) ?? big[0] : options[0]);
  return best ? { places: [best] } : null;
}

/** Longest known names inside a part that is not a place as a whole: "Remote US", "United States & EMEA". */
function scanPart(raw: string, context: Place | null): Hit | null {
  const words = raw.split(/[\s-]+/).filter(Boolean);
  const places: Place[] = [];
  let worldwide = false;
  for (let at = 0; at < words.length;) {
    let size = Math.min(4, words.length - at);
    let hit: Hit | null = null;
    for (; size > 0; size--) {
      const text = words.slice(at, at + size).join(' ');
      if (size === 1 && text.length < 4 && text !== text.toUpperCase()) continue;
      if ((hit = readPart(text, context, ''))) break;
    }
    if (hit) { places.push(...hit.places); worldwide ||= Boolean(hit.worldwide); }
    at += hit ? size : 1;
  }
  return places.length || worldwide ? { places, ...(worldwide ? { worldwide } : {}) } : null;
}

function read(text: string): JobPlaces {
  const all: Place[] = [];
  let worldwide = false;
  for (const segment of text.split(/[;|•\n/]|\s+or\s+/i)) {
    const parts = segment.split(/,|\s[-–—]\s|[():]/).map((raw) => ({ raw, clean: raw.replace(NOISE, ' ').replace(/^[\s-]+|[\s-]+$/g, '').replace(/\s+/g, ' ') }));
    let found: Place[] = [];
    let everywhere = false;
    let context: Place | null = null;
    let narrowable = false; // the last part was one place, which the part to its left may narrow
    for (let at = parts.length - 1; at >= 0; at--) {
      const { raw, clean } = parts[at]!;
      const left = plain(parts[at - 1]?.clean ?? '');
      const hit: Hit | null = readPart(raw, context, left) ?? readPart(clean, context, left) ?? scanPart(clean, context);
      if (!hit) continue;
      everywhere ||= Boolean(hit.worldwide);
      const place: Place | null = hit.places.length === 1 ? hit.places[0]! : null;
      // "Austin, TX": Austin replaces its state. "Nigeria, Kenya" keeps both.
      if (place?.state && context && narrowable && place.country === context.country && (!context.state || context.state === place.state)) found.pop();
      found.push(...hit.places);
      narrowable = place !== null;
      context = place ?? context;
    }
    // "Novi Sad, Serbia, EMEA" is in Serbia; "EMEA, Canada" is both.
    const named = found.filter((place) => !place.broad);
    const area = new Set(found.filter((place) => place.broad).map((place) => place.country));
    if (named.length && named.every((place) => area.has(place.country))) found = named;
    worldwide ||= everywhere && !found.length; // "Anywhere in France" is France
    all.push(...found);
  }
  return { worldwide, places: [...new Map(all.map((place) => [`${place.country}|${place.state ?? ''}`, place])).values()] };
}

const MAX_REMEMBERED = 20_000;
const remembered = new Map<string, JobPlaces>();
/** Jobs share locations (about 4,600 texts for 38,000 jobs), so each text is read once. */
export function readPlaces(text: string | null | undefined): JobPlaces {
  const key = (text ?? '').trim().slice(0, 300);
  let known = remembered.get(key);
  if (!known) {
    if (remembered.size >= MAX_REMEMBERED) remembered.clear();
    remembered.set(key, known = read(key));
  }
  return known;
}

/**
 * Does the job suit someone looking in `wanted`? A remote job counts anywhere in its country, or everywhere when it says
 * worldwide; any other job must be in the wanted state when one was asked for.
 */
export function matchPlace(job: { location?: string | null; workMode?: string | null }, wanted: Place[]): PlaceMatch {
  const { worldwide, places } = readPlaces(job.location);
  // Some boards call a home-based job on-site.
  const remote = job.workMode === 'REMOTE' || /\b(?:remote|home[- ]?based|work from home)\b/i.test(job.location ?? '');
  if (worldwide) return remote || job.workMode === 'UNKNOWN' ? 'YES' : 'UNCLEAR';
  if (!places.length) return 'UNCLEAR';
  let unclear = false;
  for (const want of wanted) for (const place of places) {
    if (place.country !== want.country) continue;
    if (remote || (!place.broad && (!want.state || place.state === want.state))) return 'YES';
    if (!place.state) unclear = true; // "Nigeria" when looking in Lagos, or an office somewhere in EMEA
  }
  return unclear ? 'UNCLEAR' : 'NO';
}

/** Where a search looks: its own location, else the person's country. Null: no limit ("Anywhere"), or nothing known. */
export function wantedPlaces(location: string, home: Place[]): Place[] | null {
  if (!location.trim()) return home.length ? home : null;
  const { places } = readPlaces(location);
  return places.length ? places.map(({ country, state }) => ({ country, ...(state ? { state } : {}) })) : null;
}

/** Whether a job has the wanted work arrangement. LOCAL is every one except remote; empty is any. */
export const modeFits = (wanted: string, workMode: string | null | undefined) => !wanted || (wanted === 'LOCAL' ? workMode !== 'REMOTE' : workMode === wanted);

export const countryName = (code: string): string | null => DATA.countries[code]?.[0] ?? null;

/** The person's country, from their resume; empty when it does not say. */
export function homePlaces(location: { city?: string; region?: string; countryCode?: string } | undefined): Place[] {
  if (location?.countryCode) return [{ country: location.countryCode }];
  return readPlaces([location?.city, location?.region].filter(Boolean).join(', ')).places.map(({ country }) => ({ country }));
}
