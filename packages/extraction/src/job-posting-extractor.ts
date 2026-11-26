import { createHash } from 'node:crypto';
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
}

export async function extractJobPosting(input: string): Promise<JobExtractionResult> {
  const page = await fetchPublicJobPage(input);
  const parsed = extractJobPostingFromHtml(page.html, input, page.finalUrl);
  return {
    ...parsed,
    contentHash: createHash('sha256').update(page.html).digest('hex'),
  };
}

/** Parse schema.org JobPosting JSON-LD first, then fall back to safe page metadata. */
export function extractJobPostingFromHtml(html: string, sourceUrl: string, finalUrl = sourceUrl): Omit<JobExtractionResult, 'contentHash'> {
  const structured = findJobPosting(html);
  const title = text(structured?.title) ?? metaContent(html, 'og:title') ?? tagText(html, 'title');
  const description = htmlText(structured?.description) ?? metaContent(html, 'description') ?? metaContent(html, 'og:description');
  const company = text((structured?.hiringOrganization as Record<string, unknown> | undefined)?.name);
  const location = readLocation(structured?.jobLocation) ?? remoteLocation(structured);
  const employmentType = Array.isArray(structured?.employmentType)
    ? structured?.employmentType.map(text).filter(Boolean).join(', ') || null
    : text(structured?.employmentType);
  const datePosted = text(structured?.datePosted);
  return {
    method: structured ? 'JSON_LD' : 'HTML_METADATA',
    job: { title, company, location, description, employmentType, datePosted, requirements: readRequirements(structured), sourceUrl, finalUrl },
  };
}

function findJobPosting(html: string): Record<string, unknown> | null {
  const scripts = html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi);
  for (const match of scripts) {
    try {
      const value: unknown = JSON.parse(match[1].replace(/^\uFEFF/, '').trim());
      const found = findPostingNode(value);
      if (found) return resolveHiringOrganization(found, value);
    } catch { /* malformed third-party JSON-LD is ignored */ }
  }
  return null;
}

function findPostingNode(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    for (const item of value) { const found = findPostingNode(item); if (found) return found; }
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const type = record['@type'];
  if ((typeof type === 'string' && type.toLowerCase() === 'jobposting') ||
      (Array.isArray(type) && type.some((item) => typeof item === 'string' && item.toLowerCase() === 'jobposting'))) return record;
  return findPostingNode(record['@graph']);
}

// Yoast-style @graph pages reference the employer by @id instead of embedding it.
function resolveHiringOrganization(posting: Record<string, unknown>, root: unknown): Record<string, unknown> {
  const reference = posting.hiringOrganization as Record<string, unknown> | undefined;
  if (!reference || typeof reference !== 'object' || reference.name || typeof reference['@id'] !== 'string') return posting;
  const graph = Array.isArray(root) ? root : (root as Record<string, unknown>)?.['@graph'];
  const node = Array.isArray(graph) ? graph.find((item) => item && typeof item === 'object' && item['@id'] === reference['@id']) : undefined;
  return node ? { ...posting, hiringOrganization: node } : posting;
}

function remoteLocation(posting: Record<string, unknown> | null): string | null {
  if (posting?.jobLocationType !== 'TELECOMMUTE') return null;
  const where = readLocation(posting.applicantLocationRequirements);
  return where ? `Remote (${where})` : 'Remote';
}

const REQUIREMENT_HEADING = /requirement|qualification|what you(?:'ll| will)? need|must[- ]have|who you are|skills/i;

// shortcut: only <ul>/<li> lists after a requirement-like heading are read; plain-text descriptions yield structured fields only. Upgrade with an LLM extractor in IA-3c if coverage is poor.
function readRequirements(posting: Record<string, unknown> | null): string[] {
  if (!posting) return [];
  const items: string[] = [];
  const html = typeof posting.description === 'string' ? posting.description : '';
  let previousEnd = 0;
  for (const list of html.matchAll(/<ul\b[^>]*>([\s\S]*?)<\/ul\s*>/gi)) {
    const lead = htmlText(html.slice(previousEnd, list.index)) ?? '';
    previousEnd = list.index + list[0].length;
    if (!REQUIREMENT_HEADING.test(lead.slice(-120))) continue;
    for (const item of list[1].matchAll(/<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi)) {
      const value = htmlText(item[1]);
      if (value) items.push(value.slice(0, 300));
    }
  }
  if (typeof posting.skills === 'string') items.push(...posting.skills.split(/[,;]\s*/).map((skill) => skill.trim()).filter(Boolean));
  const education = posting.educationRequirements as Record<string, unknown> | string | undefined;
  const educationName = typeof education === 'object' && education
    ? text(education.credentialCategory) ?? text(education.name) ?? (typeof education['@id'] === 'string' ? text(education['@id'].split('/').pop()) : null)
    : text(education);
  if (educationName) items.push(`Education: ${educationName}`);
  const months = Number((posting.experienceRequirements as Record<string, unknown> | undefined)?.monthsOfExperience);
  if (months > 0) items.push(`At least ${months} months of relevant experience`);
  return [...new Set(items)].slice(0, 20);
}

function readLocation(value: unknown): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  if (!first || typeof first !== 'object') return text(first);
  const address = (first as Record<string, unknown>).address;
  if (typeof address === 'string') return text(address);
  if (!address || typeof address !== 'object') return text((first as Record<string, unknown>).name);
  const record = address as Record<string, unknown>;
  return [record.addressLocality, record.addressRegion, record.addressCountry]
    .map(text).filter(Boolean).join(', ') || text((first as Record<string, unknown>).name);
}

function metaContent(html: string, name: string): string | null {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const key = attribute(tag, 'property') ?? attribute(tag, 'name');
    if (key?.toLowerCase() === name.toLowerCase()) return htmlText(attribute(tag, 'content'));
  }
  return null;
}

function attribute(tag: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = tag.match(new RegExp(`\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return match ? (match[1] ?? match[2] ?? match[3] ?? '') : null;
}

function tagText(html: string, tag: string): string | null {
  const match = html.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, 'i'));
  return htmlText(match?.[1]);
}

function htmlText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const decoded = value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<\/(?:p|div|li|br|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
  const cleaned = decoded.replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 20_000) : null;
}

function text(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const result = String(value).replace(/\s+/g, ' ').trim();
  return result ? result.slice(0, 500) : null;
}


export interface JobPageSnapshot {
  title: string;
  description: string | null;
  siteName: string | null;
  visibleText: string;
  structuredData: string[];
}

/** Normalize a bounded, user-confirmed extension snapshot through the same JobPosting parser. */
export function extractJobPostingFromSnapshot(snapshot: JobPageSnapshot, sourceUrl: string): JobExtractionResult {
  const scripts = snapshot.structuredData
    .map((value) => `<script type="application/ld+json">${value.replace(/<\/script/gi, '<\\/script')}</script>`)
    .join('');
  const syntheticHtml = `${scripts}<title>${escapeMarkup(snapshot.title)}</title>
    <meta name="description" content="${escapeAttribute(snapshot.description ?? '')}">
    <meta property="og:site_name" content="${escapeAttribute(snapshot.siteName ?? '')}">`;
  const parsed = extractJobPostingFromHtml(syntheticHtml, sourceUrl, sourceUrl);
  const job: NormalizedJobPosting = {
    ...parsed.job,
    title: parsed.job.title ?? text(snapshot.title),
    company: parsed.job.company ?? text(snapshot.siteName),
    description: parsed.job.description ?? htmlText(snapshot.description) ?? htmlText(snapshot.visibleText),
  };
  return {
    job,
    method: parsed.method,
    contentHash: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'),
  };
}

function escapeMarkup(value: string): string {
  return value.replace(/[&<>]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character]!);
}

function escapeAttribute(value: string): string {
  return escapeMarkup(value).replace(/"/g, '&quot;');
}
