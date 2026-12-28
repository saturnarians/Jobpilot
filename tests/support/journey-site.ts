/**
 * A fake employer for tests/full-journey.browser.integration.test.ts, served on 127.0.0.1:
 *
 *   GET  /feed.json              jobs in JobPilot's own feed format, read by the real Python collector
 *   GET  /acme/<id>              the job page, with schema.org JobPosting data, read by the real extractor
 *   GET  /acme/<id>/apply        a Lever-style application form
 *   POST /acme/<id>/apply        an application: recorded, then 303 to /thanks
 *   GET  /acme/<id>/thanks       "Your application has been submitted"
 *
 * Every link in the feed and on the pages is a real-looking https://jobs.lever.co address, as in production.
 * `redirectingSession` points real Chrome at this server whenever JobPilot opens such an address, and reports the
 * public address back, so every Lever rule (form path, confirmation) runs unchanged. No request leaves the machine.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BrowserSession } from '../../packages/browser-prefill/src/prefill-rehearsal.ts';

export const PUBLIC_ORIGIN = 'https://jobs.lever.co';

export interface SiteJob { id: string; title: string; location: string; workMode: 'REMOTE' | 'HYBRID' | 'ONSITE'; description: string }

/**
 * Four postings, one rule each: a clear match (remote, open to Nigeria); a match whose place is unclear (plain
 * "Remote": from which country?); a job the user's country rules out (US only); and a job the search's words rule out.
 */
export const JOBS: SiteJob[] = [
  { id: '1b0c6c5e-9f3a-4d6e-8a1b-2c3d4e5f6a7b', title: 'Backend Engineer', location: 'Remote - Nigeria', workMode: 'REMOTE',
    description: 'Build payment services in TypeScript and Node.js on PostgreSQL. You will design APIs and own reliability.' },
  { id: '4e3f9f81-c26d-4091-9d4e-5f6a7b8c9d0e', title: 'Node.js Backend Developer', location: 'Remote', workMode: 'REMOTE',
    description: 'TypeScript and Node.js APIs for our invoicing product, with PostgreSQL.' },
  { id: '2c1d7d6f-a04b-4e7f-9b2c-3d4e5f6a7b8c', title: 'Senior Node.js Developer', location: 'Remote - US', workMode: 'REMOTE',
    description: 'TypeScript and Node.js services for US customers. Must be based in the United States.' },
  { id: '3d2e8e70-b15c-4f80-8c3d-4e5f6a7b8c9d', title: 'Pastry Chef', location: 'Lagos', workMode: 'ONSITE',
    description: 'Bake bread and pastries every morning in our Lagos kitchen.' },
];

export const publicUrl = (job: SiteJob, suffix = '') => `${PUBLIC_ORIGIN}/acme/${job.id}${suffix}`;

export interface Application { jobId: string; body: string }

export interface JourneySite {
  base: string;
  feedUrl: string;
  /** Applications the site received, in order. */
  applications: Application[];
  /** The job page HTML a real browser or fetch would get for this public address. */
  page(url: string): Promise<string>;
  close(): Promise<void>;
}

const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function jobPage(job: SiteJob): string {
  const posting = { '@context': 'https://schema.org', '@type': 'JobPosting', title: job.title, description: job.description,
    hiringOrganization: { '@type': 'Organization', name: 'Acme' }, jobLocationType: job.workMode === 'REMOTE' ? 'TELECOMMUTE' : undefined,
    jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: job.location } }, datePosted: '2026-12-20', employmentType: 'FULL_TIME' };
  return `<!doctype html><html><head><title>${escape(job.title)} - Acme</title><script type="application/ld+json">${JSON.stringify(posting)}</script></head>
<body><h1>${escape(job.title)}</h1><p>${escape(job.location)}</p><p>${escape(job.description)}</p><a href="${publicUrl(job, '/apply')}">Apply for this job</a></body></html>`;
}

function formPage(job: SiteJob): string {
  return `<!doctype html><html><head><title>Apply: ${escape(job.title)}</title></head><body><h1>${escape(job.title)}</h1>
<form method="post" enctype="multipart/form-data" action="/acme/${job.id}/apply">
  <label>Full name <input name="name" required></label>
  <label>Email <input type="email" name="email" required></label>
  <label>Phone <input type="tel" name="phone" required></label>
  <label>Resume/CV <input type="file" name="resume" accept=".pdf,.doc,.docx" required></label>
  <label>Cover letter <textarea name="comments"></textarea></label>
  <button type="submit">Submit application</button>
</form></body></html>`;
}

async function read(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('latin1');
}

export async function startJourneySite(): Promise<JourneySite> {
  const applications: Application[] = [];
  const byId = new Map(JOBS.map((job) => [job.id, job]));
  let base = '';
  const server: Server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', base);
    const html = (status: number, body: string) => response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(body);
    if (url.pathname === '/feed.json') {
      const jobs = JOBS.map((job) => ({ id: job.id, title: job.title, company: 'Acme', location: job.location, work_mode: job.workMode,
        description: job.description, apply_url: publicUrl(job), source_url: publicUrl(job), posted_at: '2026-12-20T09:00:00Z' }));
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jobs }));
    }
    const match = /^\/acme\/([0-9a-f-]{36})(\/apply|\/thanks)?\/?$/.exec(url.pathname);
    const job = match ? byId.get(match[1]!) : undefined;
    if (!job) return html(404, '<h1>Not found</h1>');
    if (match![2] === '/apply' && request.method === 'POST') {
      applications.push({ jobId: job.id, body: await read(request) });
      return response.writeHead(303, { location: `/acme/${job.id}/thanks` }).end();
    }
    if (match![2] === '/apply') return html(200, formPage(job));
    if (match![2] === '/thanks') return html(200, '<h1>Thank you</h1><p>Your application has been submitted. We will be in touch.</p>');
    return html(200, jobPage(job));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base, feedUrl: `${base}/feed.json`, applications,
    page: async (address) => (await fetch(toLocal(base, address))).text(),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export const toLocal = (base: string, address: string) => new URL(address).origin === PUBLIC_ORIGIN ? `${base}${address.slice(PUBLIC_ORIGIN.length)}` : address;
export const toPublic = (base: string, address: string) => address.startsWith(base) ? `${PUBLIC_ORIGIN}${address.slice(base.length)}` : address;

/** A real Chrome session that loads https://jobs.lever.co/... from the local site and reports the public address. */
export function redirectingSession(real: BrowserSession, base: string): BrowserSession {
  const local = (address: string) => toLocal(base, address);
  const shown = (address: string) => toPublic(base, address);
  return {
    ...real,
    open: async (address) => { const opened = await real.open(local(address)); return { ...opened, finalUrl: shown(opened.finalUrl) }; },
    ...(real.currentUrl ? { currentUrl: async () => shown(await real.currentUrl!()) } : {}),
    ...(real.submit ? { submit: async (options) => { const evidence = await real.submit!(options); return { ...evidence, finalUrl: shown(evidence.finalUrl) }; } } : {}),
  };
}
