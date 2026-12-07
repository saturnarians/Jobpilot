/**
 * Web search for warm-intro contacts (docs/features/warm-intro.md). One setting, three providers:
 *
 *   JOBPILOT_SEARCH_PROVIDER=searxng  JOBPILOT_SEARCH_URL=http://127.0.0.1:8888   self-hosted, open source, free
 *   JOBPILOT_SEARCH_PROVIDER=tavily   JOBPILOT_SEARCH_API_KEY=…                   free monthly credits, no card
 *   JOBPILOT_SEARCH_PROVIDER=brave    JOBPILOT_SEARCH_API_KEY=…                   monthly credits, card on signup
 *
 * Only result titles, snippets and links are used. Result pages are never opened, so sites whose terms forbid
 * scraping (LinkedIn) are never scraped; a search result's own title and snippet are what the search engine shows.
 */
export interface SearchResult { title: string; url: string; snippet: string }
export interface WebSearch { provider: string; search(query: string, signal: AbortSignal): Promise<SearchResult[]> }

type Fetch = typeof fetch;

export function searchFromEnv(env: Record<string, string | undefined> = process.env, fetcher: Fetch = fetch): WebSearch | null {
  const provider = (env.JOBPILOT_SEARCH_PROVIDER ?? '').trim().toLowerCase();
  if (!provider) return null;
  const key = env.JOBPILOT_SEARCH_API_KEY?.trim();
  const json = async (response: Response) => {
    if (!response.ok) throw new Error(`Search failed (${response.status}).`);
    return await response.json() as Record<string, unknown>;
  };
  const list = (value: unknown) => Array.isArray(value) ? value as Array<Record<string, unknown>> : [];
  const text = (value: unknown, max: number) => typeof value === 'string' ? value.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, max) : '';
  const results = (items: Array<Record<string, unknown>>, title: string, url: string, snippet: string): SearchResult[] => items
    .map((item) => ({ title: text(item[title], 200), url: text(item[url], 500), snippet: text(item[snippet], 400) }))
    .filter((item) => item.title && /^https:\/\//.test(item.url)).slice(0, 10);

  if (provider === 'searxng') {
    const base = (env.JOBPILOT_SEARCH_URL ?? '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//.test(base)) throw new Error('JOBPILOT_SEARCH_URL must be your SearXNG address, e.g. http://127.0.0.1:8888 (JSON output enabled).');
    return { provider, async search(query, signal) {
      const data = await json(await fetcher(`${base}/search?format=json&safesearch=1&q=${encodeURIComponent(query)}`, { signal, headers: { accept: 'application/json' } }));
      return results(list(data.results), 'title', 'url', 'content');
    } };
  }
  if (!key) throw new Error(`JOBPILOT_SEARCH_PROVIDER=${provider} needs JOBPILOT_SEARCH_API_KEY.`);
  if (provider === 'tavily') {
    return { provider, async search(query, signal) {
      const data = await json(await fetcher('https://api.tavily.com/search', { method: 'POST', signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ query, search_depth: 'basic', max_results: 8, include_answer: false, include_raw_content: false }) }));
      return results(list(data.results), 'title', 'url', 'content');
    } };
  }
  if (provider === 'brave') {
    return { provider, async search(query, signal) {
      const data = await json(await fetcher(`https://api.search.brave.com/res/v1/web/search?count=8&safesearch=strict&q=${encodeURIComponent(query)}`,
        { signal, headers: { accept: 'application/json', 'x-subscription-token': key } }));
      return results(list((data.web as Record<string, unknown> | undefined)?.results), 'title', 'url', 'description');
    } };
  }
  throw new Error('JOBPILOT_SEARCH_PROVIDER must be searxng, tavily or brave.');
}

/** People who lead the team, plus the company's own careers/team pages. Quoted company name keeps results on target. */
export function contactQueries(job: { title: string | null; company: string | null }): string[] {
  const company = (job.company ?? '').replace(/"/g, '').trim();
  if (!company) return [];
  const area = teamOf(job.title);
  return [
    `"${company}" ${area ? `head of ${area} OR ${area} manager OR director of ${area}` : 'hiring manager OR head of engineering'}`,
    `"${company}" founder OR CEO OR CTO`,
  ];
}

const TEAMS: Array<[RegExp, string]> = [
  [/engineer|developer|devops|sre|platform|backend|frontend|full.?stack|software/i, 'engineering'],
  [/data|machine learning|\bml\b|\bai\b|analytics/i, 'data'],
  [/design|ux|ui\b/i, 'design'], [/product/i, 'product'], [/market/i, 'marketing'], [/sales|account exec/i, 'sales'],
  [/support|success/i, 'customer success'], [/finance|account/i, 'finance'], [/people|hr|recruit|talent/i, 'people'],
];
export function teamOf(title: string | null): string | null {
  for (const [pattern, team] of TEAMS) if (pattern.test(title ?? '')) return team;
  return null;
}
