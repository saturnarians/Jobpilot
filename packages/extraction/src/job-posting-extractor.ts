/**
 * Reads one job from a public page or an extension snapshot. The page is downloaded here, with its address checks; its
 * HTML is read by Python (services/brain/jobpilot_brain/job_page.py).
 */
import { createHash } from 'node:crypto';
import { runPython } from '../../brain/src/run-python.ts';
import type { PageKind, PageToJudge } from './page-kind.ts';
import { fetchPublicJobPage } from './public-job-fetch.ts';

export interface NormalizedJobPosting {
  title: string | null;
  company: string | null;
  location: string | null;
  description: string | null;
  employmentType: string | null;
  datePosted: string | null;
  /** Requirement lines from the posting; absent on sessions extracted before IA-3b. */
  requirements?: string[];
  sourceUrl: string;
  finalUrl: string;
}

export interface JobExtractionResult {
  job: NormalizedJobPosting;
  contentHash: string;
  method: 'JSON_LD' | 'HTML_METADATA';
  /** Set when the page does not look like one job posting: what to tell the person who pasted the link. */
  notAJob?: string;
  /** Readable text of a page without JobPosting data, for the AI second opinion (page-kind.ts). Never stored. */
  pageText?: string;
}

export interface JobPageSnapshot {
  title: string;
  description: string | null;
  siteName: string | null;
  visibleText: string;
  structuredData: string[];
}

interface PageRead {
  method: JobExtractionResult['method'];
  job: Omit<NormalizedJobPosting, 'sourceUrl' | 'finalUrl'>;
  /** Only for a page without JobPosting data. */
  kind?: PageKind | 'UNREADABLE';
  pageText?: string;
}
const READ_TIMEOUT_MS = 15_000;
const readWithPython = (input: object) => runPython('job-page', JSON.stringify(input), READ_TIMEOUT_MS) as Promise<PageRead>;

export async function extractJobPosting(input: string): Promise<JobExtractionResult> {
  const page = await fetchPublicJobPage(input);
  const result = await extractJobPostingFromHtml(page.html, input, page.finalUrl);
  // A script-only page under /jobs/ passes as a job with hardly any text, so its length counts too.
  const needsBrowser = result.notAJob === UNREADABLE_PAGE || (result.pageText !== undefined && result.pageText.length < MIN_READABLE);
  return needsBrowser ? await readRenderedPage(result) ?? result : result;
}

const FIRECRAWL_TIMEOUT_MS = 20_000; // The worker holds the page for 60 seconds.
const MAX_RENDERED_CHARS = 1_000_000;

/**
 * A page that only fills itself in with scripts, rendered by Firecrawl when the operator set JOBPILOT_FIRECRAWL_API_KEY
 * (docs/features/job-sources.md). Asks for the page's HTML, not Markdown, because Markdown loses its JobPosting data.
 * Null on any failure: the first reading stands.
 */
export async function readRenderedPage(unreadable: JobExtractionResult, key = process.env.JOBPILOT_FIRECRAWL_API_KEY?.trim(),
  fetcher: typeof fetch = fetch): Promise<JobExtractionResult | null> {
  if (!key) return null;
  const { sourceUrl, finalUrl } = unreadable.job;
  try {
    const response = await fetcher('https://api.firecrawl.dev/v2/scrape', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ url: finalUrl, formats: ['rawHtml'], onlyMainContent: false, timeout: FIRECRAWL_TIMEOUT_MS }),
      signal: AbortSignal.timeout(FIRECRAWL_TIMEOUT_MS + 2_000),
    });
    if (!response.ok) return null;
    const html = (await response.json() as { data?: { rawHtml?: string | null } }).data?.rawHtml;
    if (!html || html.length > MAX_RENDERED_CHARS) return null;
    return await extractJobPostingFromHtml(html, sourceUrl, finalUrl);
  } catch { return null; }
}

export async function extractJobPostingFromHtml(html: string, sourceUrl: string, finalUrl = sourceUrl): Promise<JobExtractionResult> {
  const { method, job, kind, pageText } = await readWithPython({ html, url: finalUrl });
  return { method, job: { ...job, sourceUrl, finalUrl }, contentHash: createHash('sha256').update(html).digest('hex'),
    ...(kind ? { notAJob: notAJobMessage(kind, job.title), pageText } : {}) };
}

/** Normalize a bounded, user-confirmed extension snapshot through the same JobPosting reader. */
export async function extractJobPostingFromSnapshot(snapshot: JobPageSnapshot, sourceUrl: string): Promise<JobExtractionResult> {
  const { method, job } = await readWithPython({ snapshot });
  return { method, job: { ...job, sourceUrl, finalUrl: sourceUrl }, contentHash: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex') };
}

/** Below this there is nothing to judge: the page is empty or fills itself in with scripts. */
const MIN_READABLE = 400;

const UNREADABLE_PAGE = 'JobPilot can’t read the text of this page; it may only appear once the page runs in a browser. Open the job in your browser and use the JobPilot extension there.';

function notAJobMessage(kind: PageKind | 'UNREADABLE', title: string | null): string | undefined {
  switch (kind) {
    case 'JOB': return undefined;
    case 'JOB_LIST': return 'This looks like a list of jobs, not one job. Open the job you want and paste the link of that page.';
    case 'UNREADABLE': return UNREADABLE_PAGE;
    case 'OTHER': return `This doesn’t look like a job posting${title ? `. The page is “${title.slice(0, 120)}”` : ''}. Paste the link of one specific job, usually the page with the Apply button.`;
  }
}

/** The final answer for a pasted link: the AI's opinion when there is one and the page is readable, otherwise the rules'. */
export async function judgePage(result: JobExtractionResult, ask?: (page: PageToJudge) => Promise<PageKind | null>): Promise<string | undefined> {
  if (!ask || !result.pageText || result.pageText.length < MIN_READABLE) return result.notAJob;
  const kind = await ask({ title: result.job.title, url: result.job.finalUrl, text: result.pageText });
  return kind ? notAJobMessage(kind, result.job.title) : result.notAJob;
}
