import test from 'node:test';
import assert from 'node:assert/strict';
import { extractJobPostingFromHtml, readRenderedPage } from '../packages/extraction/src/job-posting-extractor.ts';

const url = 'https://careers.example.com/jobs/1';
const posting = { '@context': 'https://schema.org', '@type': 'JobPosting', title: 'Platform Engineer', hiringOrganization: { name: 'Acme' }, description: 'Build reliable systems.' };
const rendered = `<html><head><script type="application/ld+json">${JSON.stringify(posting)}</script></head><body>Job</body></html>`;

test('a script-only job page is read again as rendered by Firecrawl; any failure keeps the first reading', async () => {
  const empty = await extractJobPostingFromHtml('<html><head><title>Careers</title></head><body><div id="root"></div></body></html>', url);
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const answer = (response: () => Response) => (async (target: string, init: RequestInit) => { calls.push({ url: target, init }); return response(); }) as unknown as typeof fetch;

  const read = await readRenderedPage(empty, 'fc-key', answer(() => Response.json({ success: true, data: { rawHtml: rendered } })));
  assert.equal(read?.job.title, 'Platform Engineer');
  assert.equal(read?.job.company, 'Acme');
  assert.equal(read?.job.finalUrl, url);
  assert.equal(read?.notAJob, undefined);
  assert.equal(JSON.parse(String(calls[0]!.init.body)).url, url);

  assert.equal(await readRenderedPage(empty, 'fc-key', answer(() => new Response('', { status: 429 }))), null);
  assert.equal(await readRenderedPage(empty, 'fc-key', answer(() => Response.json({ data: { rawHtml: null } }))), null);
  assert.equal(await readRenderedPage(empty, '', answer(() => { throw new Error('must not be called'); })), null, 'no key: off');
  assert.equal(calls.length, 3);
});
