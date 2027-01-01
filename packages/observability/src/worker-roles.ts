/**
 * Worker roles (docs/operations/worker-roles.md): one worker process can run every background loop (the default,
 * and what `pnpm worker` does), or only some, so AI, Chrome and page reading run in separate processes that fail,
 * restart and scale on their own:
 *
 *   pages      reading job pages (extraction lanes); light, network-bound
 *   ai         scoring users' matches with the model, and job embeddings (vector search)
 *   browser    Chrome form filling (prefill) and remote apply; 300–500 MB of RAM per lane
 *   scheduler  the pipeline (queue → prepare → fill requests), housekeeping, the daily digest, the Telegram bot
 *
 * JOBPILOT_WORKER_ROLES=all (default) or a comma list, e.g. "ai" or "pages,scheduler". Each process reports its own
 * heartbeat ("worker" for all roles, otherwise "worker:ai", "worker:browser", …), and the status report says when a
 * role is run by no live process.
 */
export const WORKER_ROLES = ['pages', 'ai', 'browser', 'scheduler'] as const;
export type WorkerRole = typeof WORKER_ROLES[number];

export function parseWorkerRoles(value: string | undefined): WorkerRole[] {
  const text = (value ?? '').trim().toLowerCase();
  if (!text || text === 'all') return [...WORKER_ROLES];
  const roles = text.split(',').map((part) => part.trim()).filter(Boolean);
  const unknown = roles.filter((role) => !(WORKER_ROLES as readonly string[]).includes(role));
  if (unknown.length) throw new Error(`JOBPILOT_WORKER_ROLES: unknown role ${unknown.join(', ')}. Use all, or a comma list of ${WORKER_ROLES.join(', ')}.`);
  // In the fixed order, once each, so the heartbeat name is the same however the list was written.
  return WORKER_ROLES.filter((role) => roles.includes(role));
}

/** The heartbeat this process reports under: "worker" when it runs everything, else "worker:" and its roles. */
export function heartbeatName(roles: readonly WorkerRole[]): 'worker' | `worker:${string}` {
  return WORKER_ROLES.every((role) => roles.includes(role)) ? 'worker' : `worker:${WORKER_ROLES.filter((role) => roles.includes(role)).join('+')}`;
}

/** Roles in a heartbeat name, or null when the name is not a worker's. */
export function rolesOf(name: string): WorkerRole[] | null {
  if (name === 'worker') return [...WORKER_ROLES];
  if (!name.startsWith('worker:')) return null;
  const roles = name.slice(7).split('+').filter((role): role is WorkerRole => (WORKER_ROLES as readonly string[]).includes(role));
  return roles.length ? roles : null;
}
