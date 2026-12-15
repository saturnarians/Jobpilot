/**
 * JSON log lines (docs/operations/monitoring.md#4-logs-and-traces-free-on-the-server), the worker's shape: {"level":"info","at":"<ISO time>",
 * "service":"api","event":"...", ...fields}. One line per event on stdout, so `docker compose logs` and Loki can
 * filter on any field. Never log URLs, emails, tokens or page text: requestId and fixed names (module, error type) only.
 */
import pino, { type DestinationStream, type Logger } from 'pino';

export type { Logger };

export function createLogger(service: string, env: Record<string, string | undefined> = process.env, destination?: DestinationStream): Logger {
  return pino({
    base: { service },
    messageKey: 'event',
    level: env.JOBPILOT_LOG_LEVEL || 'info',
    timestamp: () => `,"at":"${new Date().toISOString()}"`,
    formatters: { level: (label) => ({ level: label }) },
  }, destination);
}
