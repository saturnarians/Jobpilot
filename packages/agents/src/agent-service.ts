/**
 * Agents (docs/features/agents.md): the parts of JobPilot that act for a user without a click. Every run is one agent
 * acting as one user (agent_id + user_id), with that user's rights and no more.
 *
 * An agent acts only when all three allow it: the server switch (`agents.enabled`), the admins for this user
 * (`agent_settings.admin_allowed`) and the user (`agent_settings.user_enabled`). The worker's own queries include
 * `agentAllowedSql`, so a switched-off agent never picks up that user's work. These switches come on top of the
 * per-search consents (docs/features/pipeline.md); they never replace them.
 */
import { randomUUID } from 'node:crypto';
import type { DatabasePort, QueryExecutor } from '../../persistence/src/database-port.ts';
import { roleAtLeast } from '../../identity/src/auth-service.ts';
import { recordAudit, UserAdminError, type UserAdminService } from '../../identity/src/user-admin-service.ts';

export type AgentId = 'scorer' | 'coach' | 'preparer' | 'filler' | 'assistant' | 'navigator';
const AGENTS: ReadonlyArray<{ id: AgentId; name: string; description: string }> = [
  { id: 'scorer', name: 'Job scorer', description: 'Scores new jobs against your saved searches and queues good matches.' },
  { id: 'coach', name: 'Match coach', description: 'Suggests one search change when you had no matches for a week.' },
  { id: 'preparer', name: 'Application preparer', description: 'Reads the job page for matches, for saved searches where you turned that on.' },
  { id: 'filler', name: 'Form filler', description: 'Fills application forms for your review, for saved searches where you turned that on. Fills you start yourself still work when this is off.' },
  { id: 'assistant', name: 'AI assistants', description: 'Lets AI assistants you connected with an access token search jobs and send job links for you. They can never submit an application.' },
  { id: 'navigator', name: 'Step chooser', description: 'Asks the AI provider whose key you added on the Account page which button comes next, when JobPilot\'s own rules cannot tell. It can never choose a submit button.' },
];
const RUN_RETENTION_MS = 30 * 86_400_000;

/** SQL condition: `agentId` may act for the user in `userColumn`. Both arguments are code constants, never input. */
export function agentAllowedSql(agentId: AgentId, userColumn: string): string {
  return `EXISTS (SELECT 1 FROM agents ag WHERE ag.id = '${agentId}' AND ag.enabled = 1)
    AND NOT EXISTS (SELECT 1 FROM agent_settings ags WHERE ags.agent_id = '${agentId}' AND ags.user_id = ${userColumn} AND (ags.user_enabled = 0 OR ags.admin_allowed = 0))`;
}

export async function recordAgentRun(database: Pick<QueryExecutor, 'execute'>, agentId: AgentId, userId: string, summary: string): Promise<void> {
  await database.execute('INSERT INTO agent_runs (id, agent_id, user_id, summary, created_at) VALUES ($1, $2, $3, $4, $5)',
    [randomUUID(), agentId, userId, summary, new Date().toISOString()]);
}

export interface UserAgent { id: AgentId; name: string; description: string; enabled: boolean; allowed: boolean; lastRun: { at: string; summary: string } | null }
export interface AdminAgent { id: AgentId; name: string; enabled: boolean; usersOff: number; usersBlocked: number; runs24h: number }

export class AgentService {
  private readonly database: DatabasePort;
  private readonly users: UserAdminService;
  constructor(database: DatabasePort, users: UserAdminService) { this.database = database; this.users = users; }

  async forUser(userId: string): Promise<UserAgent[]> {
    const rows = await this.database.query<{ id: string; serverOn: number; userOn: number; allowed: number; at: string | null; summary: string | null }>(
      `SELECT a.id, a.enabled AS "serverOn", COALESCE(s.user_enabled, 1) AS "userOn", COALESCE(s.admin_allowed, 1) AS allowed, r.created_at AS at, r.summary
       FROM agents a LEFT JOIN agent_settings s ON s.agent_id = a.id AND s.user_id = $1
       LEFT JOIN agent_runs r ON r.id = (SELECT id FROM agent_runs WHERE user_id = $1 AND agent_id = a.id ORDER BY created_at DESC LIMIT 1)`, [userId]);
    return AGENTS.flatMap((agent) => {
      const row = rows.find((item) => item.id === agent.id);
      return row ? [{ ...agent, enabled: Boolean(row.userOn), allowed: Boolean(row.serverOn) && Boolean(row.allowed), lastRun: row.at ? { at: row.at, summary: row.summary! } : null }] : [];
    });
  }

  /** For work that starts with a request instead of the worker's queries. */
  async allows(id: AgentId, userId: string): Promise<boolean> {
    return Boolean(await this.database.queryOne(`SELECT 1 AS ok FROM users u WHERE u.id = $1 AND ${agentAllowedSql(id, 'u.id')}`, [userId]));
  }

  async setForUser(userId: string, id: string, enabled: unknown): Promise<void> {
    await this.writeSetting(this.database, knownAgent(id), userId, 'user_enabled', flag(enabled, 'enabled'));
  }

  async forAdmins(): Promise<AdminAgent[]> {
    const rows = await this.database.query<{ id: string; enabled: number; usersOff: number; usersBlocked: number; runs24h: number }>(
      `SELECT a.id, a.enabled, (SELECT COUNT(*) FROM agent_settings s WHERE s.agent_id = a.id AND s.user_enabled = 0) AS "usersOff",
         (SELECT COUNT(*) FROM agent_settings s WHERE s.agent_id = a.id AND s.admin_allowed = 0) AS "usersBlocked",
         (SELECT COUNT(*) FROM agent_runs r WHERE r.agent_id = a.id AND r.created_at >= $1) AS "runs24h" FROM agents a`, [new Date(Date.now() - 86_400_000).toISOString()]);
    return AGENTS.flatMap(({ id, name }) => {
      const row = rows.find((item) => item.id === id);
      return row ? [{ id, name, enabled: Boolean(row.enabled), usersOff: Number(row.usersOff), usersBlocked: Number(row.usersBlocked), runs24h: Number(row.runs24h) }] : [];
    });
  }

  /** The server switch: off stops this agent for everyone. */
  async setForServer(actorUserId: string, id: string, enabled: unknown): Promise<void> {
    const agent = knownAgent(id);
    const value = flag(enabled, 'enabled');
    await this.database.transaction(async (tx) => {
      await tx.execute('UPDATE agents SET enabled = $1 WHERE id = $2', [value, agent]);
      await recordAudit(tx, actorUserId, 'agent.server.set', null, { agent, enabled: Boolean(value) });
    });
  }

  /** Allows or blocks this agent for one user, who must rank below the admin. */
  async setAllowed(actorUserId: string, id: string, email: unknown, allowed: unknown): Promise<void> {
    const agent = knownAgent(id);
    const value = flag(allowed, 'allowed');
    if (typeof email !== 'string' || !email.trim()) throw new UserAdminError('VALIDATION', 'Give the email of the account.');
    const [actor, target] = [await this.users.findUser(actorUserId), await this.users.findUser(email)];
    if (roleAtLeast(target.role, actor.role)) throw new UserAdminError('FORBIDDEN', 'You can only change agents for accounts with a lower role than yours.');
    await this.database.transaction(async (tx) => {
      await this.writeSetting(tx, agent, target.id, 'admin_allowed', value);
      await recordAudit(tx, actorUserId, 'agent.user.set', target.id, { agent, allowed: Boolean(value) });
    });
  }

  private async writeSetting(database: Pick<QueryExecutor, 'execute'>, agentId: AgentId, userId: string, column: 'user_enabled' | 'admin_allowed', value: number): Promise<void> {
    await database.execute(`INSERT INTO agent_settings (agent_id, user_id, ${column}, updated_at) VALUES ($1, $2, $3, $4)
      ON CONFLICT (agent_id, user_id) DO UPDATE SET ${column} = excluded.${column}, updated_at = excluded.updated_at`, [agentId, userId, value, new Date().toISOString()]);
  }
}

/** Deletes run records past their 30 days; the worker calls it hourly. */
export async function purgeAgentRuns(database: Pick<QueryExecutor, 'execute'>): Promise<void> {
  await database.execute('DELETE FROM agent_runs WHERE created_at < $1', [new Date(Date.now() - RUN_RETENTION_MS).toISOString()]);
}

function knownAgent(id: string): AgentId {
  const agent = AGENTS.find((item) => item.id === id);
  if (!agent) throw new UserAdminError('NOT_FOUND', 'No agent with that id.');
  return agent.id;
}

function flag(value: unknown, name: string): 0 | 1 {
  if (typeof value !== 'boolean') throw new UserAdminError('VALIDATION', `${name} must be true or false.`);
  return value ? 1 : 0;
}
