/**
 * Which company job board a pasted job link belongs to (docs/features/job-sources.md → "Sources suggested by pasted
 * links"). Pure: no network. The collector checks the board through the provider's public feed before anything is
 * collected, so a wrong guess here costs one request, never a bad source.
 *
 * Slug rules match the collector's `feed_url` (services/collector/jobpilot_collector/providers.py), which validates
 * them again before any request.
 */

/** Providers the collector can read, with the board identified from a careers-page link. */
export type BoardProvider = 'greenhouse' | 'lever' | 'ashby' | 'smartrecruiters' | 'personio' | 'breezy' | 'bamboohr' | 'recruitee';

export type BoardLink =
  /** A board the collector knows how to read. */
  | { kind: 'BOARD'; provider: BoardProvider; board: string; region: 'eu' | null; host: string; key: string }
  /** A public https site JobPilot has no reader for; an operator decides. Only the host is kept. */
  | { kind: 'SITE'; host: string; key: string }
  /** Never suggested: sites whose terms forbid collection, or that have no third-party terms (Workday). */
  | { kind: 'EXCLUDED'; host: string }
  /** Not a public https URL (a bad URL, an IP address, localhost, a port). */
  | { kind: 'INVALID' };

const COMPANY_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Subdomains that are the vendor's own site, never a company's board. */
const VENDOR_SUBDOMAINS = new Set(['www', 'api', 'app', 'apps', 'help', 'support', 'status', 'docs', 'developers', 'blog', 'jobs', 'careers', 'login', 'auth', 'admin', 'mail', 'static', 'cdn']);

/** Path segments on board hosts that are not a company slug. */
const NOT_A_BOARD = new Set(['embed', 'api', 'v0', 'v1', 'static', 'assets', 'favicon.ico', 'robots.txt', 'sitemap.xml']);

/** Hosts (and their subdomains) never suggested. Their terms forbid automated collection, or give none to third parties. */
const EXCLUDED_DOMAINS = ['linkedin.com', 'indeed.com', 'glassdoor.com', 'myworkdayjobs.com', 'myworkdaysite.com', 'workday.com',
  'facebook.com', 'instagram.com', 'x.com', 'twitter.com', 'wa.me', 'whatsapp.com', 't.me', 'telegram.org', 'google.com', 'goo.gl', 'bit.ly'];
/** Country variants of the same sites: indeed.co.uk, uk.linkedin.com, glassdoor.co.in, ng.indeed.com. */
const EXCLUDED_NAMES = ['linkedin', 'indeed', 'glassdoor'];

/** Subdomain boards: host suffix → provider. */
const SUBDOMAIN_PROVIDERS: ReadonlyArray<[suffix: string, provider: BoardProvider]> = [
  ['.jobs.personio.de', 'personio'], ['.breezy.hr', 'breezy'], ['.bamboohr.com', 'bamboohr'], ['.recruitee.com', 'recruitee'],
];

export function boardKey(provider: string, board: string, region: string | null): string {
  return `${provider}:${region ?? ''}:${provider === 'smartrecruiters' ? board : board.toLowerCase()}`;
}

/** The board a job link belongs to, if any. */
export function boardFromJobUrl(input: string): BoardLink {
  let url: URL;
  try { url = new URL(input.trim()); } catch { return { kind: 'INVALID' }; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return { kind: 'INVALID' };
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  // A public name: at least one dot, letters in the last label (so no IPv4), no IPv6 brackets, not localhost.
  if (!host.includes('.') || host.startsWith('[') || !/[a-z]/.test(host.split('.').at(-1) ?? '') || host.endsWith('.localhost') || host.endsWith('.local')) {
    return { kind: 'INVALID' };
  }
  if (EXCLUDED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))
    || host.split('.').some((label) => EXCLUDED_NAMES.includes(label))) {
    return { kind: 'EXCLUDED', host };
  }
  const first = decodeSegment(url.pathname.split('/').filter(Boolean)[0]);
  const board = (provider: BoardProvider, slug: string | undefined, region: 'eu' | null = null): BoardLink => {
    if (!slug || NOT_A_BOARD.has(slug.toLowerCase()) || !COMPANY_SLUG.test(slug)) return site(host);
    return { kind: 'BOARD', provider, board: slug, region, host, key: boardKey(provider, slug, region) };
  };

  if (host === 'boards.greenhouse.io' || host === 'job-boards.greenhouse.io') {
    // The embed form names the board in ?for=acme.
    return board('greenhouse', first === 'embed' ? url.searchParams.get('for') ?? undefined : first);
  }
  // Greenhouse EU boards use a different API host the collector does not read yet.
  if (host === 'jobs.lever.co') return board('lever', first);
  if (host === 'jobs.eu.lever.co') return board('lever', first, 'eu');
  if (host === 'jobs.ashbyhq.com') return board('ashby', first);
  // SmartRecruiters company identifiers are case-sensitive; the path keeps the original case.
  if (host === 'jobs.smartrecruiters.com' || host === 'careers.smartrecruiters.com') return board('smartrecruiters', first);

  for (const [suffix, provider] of SUBDOMAIN_PROVIDERS) {
    if (!host.endsWith(suffix)) continue;
    const label = host.slice(0, -suffix.length);
    if (!DNS_LABEL.test(label) || VENDOR_SUBDOMAINS.has(label)) return site(host);
    return { kind: 'BOARD', provider, board: label, region: null, host, key: boardKey(provider, label, null) };
  }
  return site(host);
}

function site(host: string): BoardLink {
  return { kind: 'SITE', host, key: `host:${host}` };
}

function decodeSegment(segment: string | undefined): string | undefined {
  if (segment === undefined) return undefined;
  try { return decodeURIComponent(segment); } catch { return undefined; }
}
