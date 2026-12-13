/**
 * What a personal access token may call (docs/features/remote-apply.md §MCP). Everything not listed is refused, so a
 * new route is never reachable with a token by accident. Account, billing, profile, token and Telegram settings stay
 * session-only: a leaked token can read jobs and drive applications through the review flow, nothing more.
 * Approving a submit is not here on purpose: an assistant cannot prove that the user agreed, so the user approves in
 * JobPilot or Telegram.
 */
import type { ApiTokenScope } from '../../../../packages/identity/src/api-token-service.ts';

const ID = '[0-9a-f-]{36}';
const RULES: Array<{ method: string; path: RegExp; scope: ApiTokenScope }> = [
  { method: 'GET', path: /^\/api\/v1\/jobs$/, scope: 'jobs:read' },
  // One job by id (collector ids are not UUIDs); also /api/v1/jobs/saved, the user's saved jobs.
  { method: 'GET', path: /^\/api\/v1\/jobs\/[A-Za-z0-9:._-]{1,200}$/, scope: 'jobs:read' },
  { method: 'GET', path: /^\/api\/v1\/remote-apply\/requests$/, scope: 'applications:read' },
  { method: 'GET', path: new RegExp(`^/api/v1/remote-apply/requests/${ID}$`, 'i'), scope: 'applications:read' },
  { method: 'GET', path: new RegExp(`^/api/v1/remote-apply/requests/${ID}/screenshot$`, 'i'), scope: 'applications:read' },
  { method: 'POST', path: /^\/api\/v1\/remote-apply\/requests$/, scope: 'applications:write' },
  { method: 'POST', path: new RegExp(`^/api/v1/remote-apply/requests/${ID}/skip$`, 'i'), scope: 'applications:write' },
];

export function apiTokenAllows(method: string, pathname: string, scopes: readonly ApiTokenScope[]): boolean {
  return RULES.some((rule) => rule.method === method && rule.path.test(pathname) && scopes.includes(rule.scope));
}
