/**
 * A stand-in AI server for load tests: speaks the OpenAI Chat Completions API, waits --latency ms per call like a
 * hosted model, and answers each purpose with a valid reply. It counts calls, peak parallel calls and identical
 * requests, so a test sees how many calls the worker made and how many were repeats. Never used outside load tests.
 */
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export interface StandInStats { calls: number; byPurpose: Record<string, number>; peakParallel: number; repeats: number }

const ANSWERS: Record<string, unknown> = {
  job_fit: { score: 7, reasons: ['Stand-in reason'], missing: [] },
  page_kind: { kind: 'JOB' },
  field_map: { mappings: [] },
  tailored_cv: { highlights: [] },
  cover_letter: { paragraphs: [] },
  screening_answers: { answers: [] },
};

export async function startStandInModel(options: { latencyMs: number; port?: number; maxParallel?: number }): Promise<{ url: string; stats: StandInStats; close: () => Promise<void> }> {
  const stats: StandInStats = { calls: 0, byPurpose: {}, peakParallel: 0, repeats: 0 };
  const seen = new Set<string>();
  let parallel = 0;
  const server: Server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', async () => {
      if (request.method !== 'POST' || !request.url?.endsWith('/chat/completions')) { response.writeHead(404).end(); return; }
      // Like a provider's concurrency limit: beyond it, answer 429 straight away.
      if (options.maxParallel && parallel >= options.maxParallel) { response.writeHead(429, { 'content-type': 'application/json' }).end('{"error":{"message":"rate limited"}}'); return; }
      parallel++;
      stats.peakParallel = Math.max(stats.peakParallel, parallel);
      try {
        const parsed = JSON.parse(body) as { messages?: unknown; response_format?: { json_schema?: { name?: string } } };
        const purpose = parsed.response_format?.json_schema?.name ?? 'unknown';
        const key = createHash('sha256').update(JSON.stringify([purpose, parsed.messages])).digest('hex');
        if (seen.has(key)) stats.repeats++; else seen.add(key);
        stats.calls++;
        stats.byPurpose[purpose] = (stats.byPurpose[purpose] ?? 0) + 1;
        await delay(options.latencyMs);
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: JSON.stringify(ANSWERS[purpose] ?? {}) } }],
          usage: { prompt_tokens: Math.ceil(body.length / 4), completion_tokens: 20 },
        }));
      } finally { parallel--; }
    });
  });
  await new Promise<void>((done) => server.listen(options.port ?? 0, '127.0.0.1', done));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { url: `http://127.0.0.1:${port}/v1`, stats, close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }) };
}
