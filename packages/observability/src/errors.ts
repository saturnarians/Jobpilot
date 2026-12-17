/**
 * Error reports (docs/operations/monitoring.md#errors) to Sentry or GlitchTip, its open-source, self-hostable
 * twin (same SDK and DSN format). Off unless SENTRY_DSN is set; the SDK is only loaded then.
 *
 * Privacy by default: no request data, users, cookies, breadcrumbs or tracing are sent, and error MESSAGES are
 * replaced by the error type, because a message can contain a URL, an email or page text. What remains is the
 * error type, stack trace (code locations), module and release. JOBPILOT_ERROR_REPORTS_INCLUDE_MESSAGES=true
 * keeps messages, for a self-hosted GlitchTip you control.
 *
 * Request tracing (OpenTelemetry, which the Sentry SDK runs on): SENTRY_TRACES_SAMPLE_RATE between 0 and 1, default 0.
 * One span per API request, named by method and module only (never the URL), so errors link to their request.
 */
export interface ErrorReporter { capture(error: unknown, module: string): void; trace<T>(name: string, run: () => Promise<T>): Promise<T>; flush(): Promise<void> }

const NOOP: ErrorReporter = { capture() { /* off */ }, trace: (_name, run) => run(), async flush() { /* off */ } };

export function tracesSampleRate(env: Record<string, string | undefined>): number {
  const raw = env.SENTRY_TRACES_SAMPLE_RATE?.trim();
  if (!raw) return 0;
  const rate = Number(raw);
  if (!(rate >= 0 && rate <= 1)) throw new Error('SENTRY_TRACES_SAMPLE_RATE must be a number from 0 to 1, such as 0.1.');
  return rate;
}

export async function errorReporterFromEnv(service: 'api' | 'worker', env: Record<string, string | undefined> = process.env): Promise<ErrorReporter> {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) return NOOP;
  try { new URL(dsn); } catch { throw new Error('SENTRY_DSN must be the DSN URL from Sentry or GlitchTip.'); }
  const keepMessages = env.JOBPILOT_ERROR_REPORTS_INCLUDE_MESSAGES === 'true';
  const sampleRate = tracesSampleRate(env);
  const Sentry = await import('@sentry/node');
  Sentry.init({
    dsn,
    environment: env.SENTRY_ENVIRONMENT || env.NODE_ENV || 'development',
    release: env.JOBPILOT_RELEASE || undefined,
    defaultIntegrations: false, // no HTTP/console instrumentation: those would record URLs and log lines
    // Sentry 11 collects all of these unless told not to.
    dataCollection: {
      userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false,
      graphQL: { document: false, variables: false }, genAI: { inputs: false, outputs: false }, mcp: { inputs: false, outputs: false },
      databaseQueryData: false, queues: false, stackFrameVariables: false,
    },
    tracesSampleRate: sampleRate,
    traceLifecycle: 'static', // Sentry 11 streams spans by default, which skips beforeSendTransaction and its redaction
    maxBreadcrumbs: 0,
    beforeSend(event) {
      const clean = redactEvent(event, keepMessages);
      delete clean.breadcrumbs; delete clean.extra;
      clean.server_name = service; // not the host name
      return clean;
    },
    beforeSendTransaction(event) { // edited in place: transaction events hold functions structuredClone rejects
      delete event.request; delete event.user; delete event.breadcrumbs; delete event.extra;
      event.server_name = service;
      return event;
    },
  });
  Sentry.setTag('service', service);
  return {
    capture(error, module) { Sentry.withScope((scope) => { scope.setTag('module', module); Sentry.captureException(error); }); },
    trace: (name, run) => sampleRate ? Sentry.startSpan({ name, op: 'http.server', forceTransaction: true }, run) : run(),
    async flush() { await Sentry.flush(2_000); },
  };
}

/** Same redaction, testable without the SDK. */
export function redactEvent<T extends { exception?: { values?: Array<{ type?: string; value?: string }> }; message?: string; request?: unknown; user?: unknown }>(event: T, keepMessages = false): T {
  const copy = structuredClone(event);
  delete copy.request; delete copy.user;
  if (!keepMessages) {
    for (const exception of copy.exception?.values ?? []) exception.value = exception.type ?? 'Error';
    if (copy.message) copy.message = 'redacted';
  }
  return copy;
}
