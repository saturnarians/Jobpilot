/**
 * Request traces (docs/operations/monitoring.md#4-logs-and-traces-free-on-the-server) to Grafana Tempo, or any OpenTelemetry collector, over
 * OTLP/HTTP JSON. Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set (e.g. http://tempo:4318).
 *
 * One span per API request or worker task, no SDK: a span is a name, two times and a few attributes, so a batch POST is enough.
 * The trace ID is the request ID without dashes, so `x-request-id` from a user's report finds the trace in Grafana.
 * Privacy, same rules as error reports: the span is named by method and module only (never the URL), and its
 * attributes are the HTTP status and the request ID. No user, path, query or body.
 */
import { randomBytes } from 'node:crypto';

export interface SpanEnd { status?: number; failed?: boolean }

export interface Tracer {
  /**
   * Starts a span; call the returned function when the work is done, with the HTTP status for a request or
   * `failed` for background work. A span never ended is never sent (the worker drops idle polls that way).
   * Without a request ID the trace ID is random.
   */
  start(name: string, requestId?: string): (end: SpanEnd) => void;
  flush(): Promise<void>;
}

interface Span { traceId: string; spanId: string; name: string; kind: 2; startTimeUnixNano: string; endTimeUnixNano: string; attributes: unknown[]; status: { code: 1 | 2 } }

const NOOP: Tracer = { start: () => () => { /* off */ }, async flush() { /* off */ } };
const MAX_BUFFERED = 2_000; // a down Tempo must not grow the API's memory: newer spans are dropped past this

export function tracesEndpoint(env: Record<string, string | undefined>): URL | null {
  const raw = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('OTEL_EXPORTER_OTLP_ENDPOINT must be a URL such as http://tempo:4318.'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('OTEL_EXPORTER_OTLP_ENDPOINT must be an http(s) URL.');
  return new URL(`${url.href.replace(/\/$/, '')}/v1/traces`);
}

const nanos = (ms: number): string => (BigInt(Math.round(ms * 1_000)) * 1_000n).toString();

export function tracerFromEnv(service: string, env: Record<string, string | undefined> = process.env, send: typeof fetch = fetch): Tracer {
  const endpoint = tracesEndpoint(env);
  if (!endpoint) return NOOP;
  let buffer: Span[] = [];
  const flush = async (): Promise<void> => {
    if (buffer.length === 0) return;
    const spans = buffer; buffer = [];
    const body = {
      resourceSpans: [{
        resource: { attributes: [{ key: 'service.name', value: { stringValue: `jobpilot-${service}` } }] },
        scopeSpans: [{ scope: { name: 'jobpilot' }, spans }],
      }],
    };
    // Traces are best effort: a failed export loses that batch, never the request.
    await send(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5_000) })
      .then((response) => response.body?.cancel()).catch(() => undefined);
  };
  setInterval(() => { void flush(); }, 5_000).unref();
  return {
    start(name, requestId) {
      const startedAt = performance.timeOrigin + performance.now();
      return ({ status, failed = status !== undefined && status >= 500 }) => {
        if (buffer.length >= MAX_BUFFERED) return;
        const attributes: unknown[] = [];
        if (status !== undefined) attributes.push({ key: 'http.response.status_code', value: { intValue: status } });
        if (requestId) attributes.push({ key: 'jobpilot.request_id', value: { stringValue: requestId } });
        buffer.push({
          traceId: requestId ? requestId.replaceAll('-', '') : randomBytes(16).toString('hex'),
          spanId: randomBytes(8).toString('hex'),
          name,
          kind: 2, // server
          startTimeUnixNano: nanos(startedAt),
          endTimeUnixNano: nanos(performance.timeOrigin + performance.now()),
          attributes,
          status: { code: failed ? 2 : 1 },
        });
      };
    },
    flush,
  };
}
