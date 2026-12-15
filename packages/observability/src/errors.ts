/**
 * Error reports (docs/operations/monitoring.md#errors) to Sentry or GlitchTip, its open-source, self-hostable
 * twin (same SDK and DSN format). Off unless SENTRY_DSN is set; the SDK is only loaded then.
 *
 * Privacy by default: no request data, users, cookies, breadcrumbs or tracing are sent, and error MESSAGES are
 * replaced by the error type, because a message can contain a URL, an email or page text. What remains is the
 * error type, stack trace (code locations), module and release. JOBPILOT_ERROR_REPORTS_INCLUDE_MESSAGES=true
 * keeps messages, for a self-hosted GlitchTip you control.
 */
export interface ErrorReporter { capture(error: unknown, module: string): void; flush(): Promise<void> }

const NOOP: ErrorReporter = { capture() { /* off */ }, async flush() { /* off */ } };

export async function errorReporterFromEnv(service: 'api' | 'worker', env: Record<string, string | undefined> = process.env): Promise<ErrorReporter> {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) return NOOP;
  try { new URL(dsn); } catch { throw new Error('SENTRY_DSN must be the DSN URL from Sentry or GlitchTip.'); }
  const keepMessages = env.JOBPILOT_ERROR_REPORTS_INCLUDE_MESSAGES === 'true';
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
    tracesSampleRate: 0,
    maxBreadcrumbs: 0,
    beforeSend(event) {
      const clean = redactEvent(event, keepMessages);
      delete clean.breadcrumbs; delete clean.extra;
      clean.server_name = service; // not the host name
      return clean;
    },
  });
  Sentry.setTag('service', service);
  return {
    capture(error, module) { Sentry.withScope((scope) => { scope.setTag('module', module); Sentry.captureException(error); }); },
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
