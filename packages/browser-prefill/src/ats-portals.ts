/**
 * Applicant tracking systems with their own adapter: which hosts they serve, how a posting link becomes the link of
 * its application form, and how sure we are of that shape. One table, so adding a portal is one entry plus tests.
 *
 * Every adapter here only handles public forms that need no sign-in. A redirect to a sign-in page, a verification
 * check or a password field hands the job back to the user (prefill-rehearsal.ts), whatever this table says.
 *
 * `evidence` records where the URL shape comes from, so nobody mistakes a guess for a measurement:
 *   documented   the vendor documents the posting/form URLs
 *   observed     seen in public postings (dates in docs/features/remote-apply.md §3)
 * Neither replaces the live check required before a portal is listed for submit (docs/automation-safety.md §10).
 */

export type AtsAdapterId =
  | 'greenhouse-rehearsal' | 'lever-rehearsal' | 'ashby-rehearsal' | 'workable-rehearsal' | 'smartrecruiters-rehearsal'
  | 'recruitee-rehearsal' | 'teamtailor-rehearsal' | 'bamboohr-rehearsal' | 'breezy-rehearsal' | 'jazzhr-rehearsal'
  | 'personio-rehearsal' | 'jobvite-rehearsal';

export interface AtsPortal {
  id: AtsAdapterId;
  name: string;
  /** Exact hosts. */
  hosts?: readonly string[];
  /** Company subdomains: <tenant>.<suffix>, where <tenant> is one DNS label. */
  tenantOf?: readonly string[];
  /** The application form's path and query for a posting or form path, or null when the path is not a posting. */
  form: (path: string, url: URL) => { path: string; query?: Record<string, string> } | null;
  evidence: 'documented' | 'observed';
  /** The same form at an address that does not redirect to the employer's own site, for a form URL from `form`. */
  direct?: (formPath: string) => string | null;
  /** Extra signs that a submit reached the portal's confirmation page (on top of the shared ones). */
  confirmation?: { path?: RegExp; text?: RegExp };
}

const SLUG = '[A-Za-z0-9][A-Za-z0-9_.%-]{0,99}';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const match = (path: string, pattern: string) => path.match(new RegExp(`^${pattern}/?$`, 'i'));

export const ATS_PORTALS: readonly AtsPortal[] = Object.freeze([
  {
    // <host>/<board>/jobs/<id>; the form is on the posting page. Company sites embed the same form in an iframe at
    // /embed/job_app?for=<board>&token=<id> (Greenhouse's documented embed); that is opened as the board's own page.
    // Employers can make the board page redirect to their own careers site; the documented embed never does.
    direct: (path) => { const m = match(path, `/(${SLUG})/jobs/(\\d+)`); return m ? `https://job-boards.greenhouse.io/embed/job_app?for=${m[1]}&token=${m[2]}` : null; },
    id: 'greenhouse-rehearsal', name: 'Greenhouse', hosts: ['boards.greenhouse.io', 'job-boards.greenhouse.io'], evidence: 'documented',
    form: (path, url) => {
      if (match(path, '/embed/job_app')) {
        const board = url.searchParams.get('for') ?? '', token = url.searchParams.get('token') ?? '';
        return new RegExp(`^${SLUG}$`).test(board) && /^\d{1,20}$/.test(token) ? { path: `/${board}/jobs/${token}` } : null;
      }
      return match(path, `/(${SLUG})/jobs/(\\d+)`) ? { path: path.replace(/\/$/, '') } : null;
    },
  },
  {
    // jobs.lever.co/<company>/<posting-id>[/apply]; the form is on /apply. EU accounts use jobs.eu.lever.co.
    id: 'lever-rehearsal', name: 'Lever', hosts: ['jobs.lever.co', 'jobs.eu.lever.co'], evidence: 'documented',
    form: (path) => { const m = match(path, `/(${SLUG})/(${UUID})(?:/apply)?`); return m ? { path: `/${m[1]}/${m[2]!.toLowerCase()}/apply` } : null; },
    confirmation: { path: /\/thanks\/?$/ },
  },
  {
    // jobs.ashbyhq.com/<org>/<posting-id>[/application]; the form is on /application.
    id: 'ashby-rehearsal', name: 'Ashby', hosts: ['jobs.ashbyhq.com'], evidence: 'documented',
    form: (path) => { const m = match(path, `/(${SLUG})/(${UUID})(?:/application)?`); return m ? { path: `/${m[1]}/${m[2]!.toLowerCase()}/application` } : null; },
  },
  {
    // apply.workable.com/[<account>/]j/<SHORTCODE>[/apply]; the form is on /apply/.
    id: 'workable-rehearsal', name: 'Workable', hosts: ['apply.workable.com'], evidence: 'observed',
    form: (path) => { const m = match(path, '(?:/([A-Za-z0-9_-]+))?/j/([0-9A-F]{6,16})(?:/apply)?'); return m ? { path: `${m[1] ? `/${m[1]}` : ''}/j/${m[2]!.toUpperCase()}/apply/` } : null; },
  },
  {
    // jobs.smartrecruiters.com/<Company>/<posting-id>[-title]: ?oga=true opens the application form on the posting.
    // The one-click form link (/oneclick-ui/company/<Company>/publication/<uuid>) is accepted as it is.
    id: 'smartrecruiters-rehearsal', name: 'SmartRecruiters', hosts: ['jobs.smartrecruiters.com'], evidence: 'observed',
    form: (path) => {
      const oneClick = match(path, `/oneclick-ui/company/(${SLUG})/publication/(${UUID})`);
      if (oneClick) return { path: `/oneclick-ui/company/${oneClick[1]}/publication/${oneClick[2]!.toLowerCase()}` };
      const m = match(path, `/(${SLUG})/(\\d{6,20})(?:-[A-Za-z0-9_%-]{1,200})?`);
      return m ? { path: `/${m[1]}/${m[2]}`, query: { oga: 'true' } } : null;
    },
  },
  {
    // <company>.recruitee.com/o/<offer-slug>[/c/new]; the form is on /c/new.
    id: 'recruitee-rehearsal', name: 'Recruitee', tenantOf: ['recruitee.com'], evidence: 'observed',
    form: (path) => { const m = match(path, '/o/([A-Za-z0-9][A-Za-z0-9_-]{0,200})(?:/c/new)?'); return m ? { path: `/o/${m[1]}/c/new` } : null; },
  },
  {
    // <company>.teamtailor.com/jobs/<id>-<title>[/applications/new]; Teamtailor documents the form on /applications/new.
    id: 'teamtailor-rehearsal', name: 'Teamtailor', tenantOf: ['teamtailor.com'], evidence: 'documented',
    form: (path) => { const m = match(path, '/jobs/(\\d{1,12}(?:-[A-Za-z0-9_%-]{1,200})?)(?:/applications/new)?'); return m ? { path: `/jobs/${m[1]}/applications/new` } : null; },
  },
  {
    // <company>.bamboohr.com/careers/<id>; the form is on the posting page.
    id: 'bamboohr-rehearsal', name: 'BambooHR', tenantOf: ['bamboohr.com'], evidence: 'observed',
    form: (path) => { const m = match(path, '/careers/(\\d{1,10})'); return m ? { path: `/careers/${m[1]}` } : null; },
  },
  {
    // <company>.breezy.hr/p/<id>-<title>[/apply]; the form is on /apply.
    id: 'breezy-rehearsal', name: 'Breezy HR', tenantOf: ['breezy.hr'], evidence: 'observed',
    form: (path) => { const m = match(path, '/p/([0-9a-f]{8,16}(?:-[A-Za-z0-9_%-]{1,200})?)(?:/apply)?'); return m ? { path: `/p/${m[1]}/apply` } : null; },
  },
  {
    // <company>.applytojob.com/apply/<code>/<title>; the form is on the posting page.
    id: 'jazzhr-rehearsal', name: 'JazzHR', tenantOf: ['applytojob.com'], evidence: 'observed',
    form: (path) => { const m = match(path, '/apply/([A-Za-z0-9]{6,16})(?:/([A-Za-z0-9_%-]{1,200}))?'); return m ? { path: `/apply/${m[1]}${m[2] ? `/${m[2]}` : ''}` } : null; },
  },
  {
    // <company>.jobs.personio.de|com/job/<id>[/apply]; the form is on /apply (live check 2026-12-13: the posting page only links to it).
    id: 'personio-rehearsal', name: 'Personio', tenantOf: ['jobs.personio.de', 'jobs.personio.com'], evidence: 'observed',
    form: (path) => { const m = match(path, '/job/(\\d{1,12})(?:/apply)?'); return m ? { path: `/job/${m[1]}/apply` } : null; },
  },
  {
    // jobs.jobvite.com/<company>/job/<id>[/apply]; the form is on /apply.
    id: 'jobvite-rehearsal', name: 'Jobvite', hosts: ['jobs.jobvite.com'], evidence: 'observed',
    form: (path) => { const m = match(path, `/(${SLUG})/job/([A-Za-z0-9]{6,16})(?:/apply)?`); return m ? { path: `/${m[1]}/job/${m[2]}/apply` } : null; },
  },
] satisfies AtsPortal[]);

const TENANT = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The portal serving a host, if any. Tenants must be a single label: a.b.recruitee.com is not a Recruitee board. */
export function portalForHost(hostname: string): AtsPortal | null {
  const host = hostname.toLowerCase();
  for (const portal of ATS_PORTALS) {
    if (portal.hosts?.includes(host)) return portal;
    for (const suffix of portal.tenantOf ?? []) {
      if (host.endsWith(`.${suffix}`) && TENANT.test(host.slice(0, -suffix.length - 1))) return portal;
    }
  }
  return null;
}

/** Names for user-facing messages ("Greenhouse, Lever, … and Jobvite"). */
export const NAMED_PORTALS = (() => {
  const names = ATS_PORTALS.map((portal) => portal.name);
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
})();

/**
 * Hosts and company-subdomain suffixes of every portal, for in-page scripts that look for a portal's form embedded in
 * another site (an iframe). Matching there is only a hint: the address is always re-checked with resolvePrefillTarget.
 */
export const PORTAL_HOST_HINTS: { hosts: string[]; suffixes: string[] } = {
  hosts: ATS_PORTALS.flatMap((portal) => portal.hosts ?? []),
  suffixes: ATS_PORTALS.flatMap((portal) => portal.tenantOf ?? []),
};
