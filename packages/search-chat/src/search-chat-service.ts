/**
 * Search chat storage and turns (docs/features/search-chat.md).
 *
 * - Chats (history) are kept for JOBPILOT_SEARCH_CHAT_RETENTION_DAYS (30) after the last message, then deleted.
 * - Memory is a visible list the user confirms item by item; each new chat starts from it.
 * - Only the user's confirmed saved search becomes a filter; the chat never saves one by itself.
 */
import { randomUUID } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { aiFor, GenerationUnavailableError, type GeneratorConfig } from '../../generation/src/text-generation.ts';
import type { SavedSearch, ScoringService } from '../../scoring/src/scoring-service.ts';
import {
  buildTurnRequest, describe, EMPTY_PROPOSAL, isSensitive, MEMORY_KINDS, normalizeProposal, parseTurn, proposalFromMemory, rulesTurn,
  type ChatTurn, type MemoryItem, type MemoryKind, type Proposal, type TurnResult,
} from './chat.ts';

export class SearchChatError extends Error {
  readonly code: 'NOT_FOUND' | 'VALIDATION' | 'LIMIT';
  constructor(code: SearchChatError['code'], message: string) { super(message); this.code = code; this.name = 'SearchChatError'; }
}

export interface StoredMemory extends MemoryItem { id: string; updatedAt: string }
export interface ChatSummary { id: string; title: string; summary: string; updatedAt: string; expiresAt: string }

const MAX_CHATS = 50;
const MAX_MESSAGES = 60;
const MAX_MEMORY = 40;

export function readRetentionDays(env: Record<string, string | undefined> = process.env): number {
  const raw = env.JOBPILOT_SEARCH_CHAT_RETENTION_DAYS;
  if (raw === undefined || raw === '') return 30;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 365) throw new Error('JOBPILOT_SEARCH_CHAT_RETENTION_DAYS must be a whole number from 1 to 365.');
  return value;
}

export class SearchChatService {
  private readonly database: DatabasePort;
  private readonly deps: { scoring: Pick<ScoringService, 'createSearch'>; generation: GeneratorConfig | null; retentionDays: number; now?: () => Date };

  constructor(database: DatabasePort, deps: SearchChatService['deps']) {
    this.database = database;
    this.deps = deps;
  }

  private nowDate(): Date { return this.deps.now ? this.deps.now() : new Date(); }
  private expiry(): string { return new Date(this.nowDate().getTime() + this.deps.retentionDays * 86_400_000).toISOString(); }

  /** Deletes expired chats (with their messages). Run by the worker and before every list. */
  async purgeExpired(): Promise<number> {
    return (await this.database.execute('DELETE FROM search_chats WHERE expires_at <= $1', [this.nowDate().toISOString()])).changes;
  }

  // ---- Memory ---------------------------------------------------------------------------------------------------

  async memory(userId: string, tenantId: string): Promise<StoredMemory[]> {
    return this.database.query<StoredMemory>(`SELECT id, kind, value, updated_at AS "updatedAt" FROM search_memory WHERE user_id = $1 AND tenant_id = $2
      ORDER BY kind, value`, [userId, tenantId]);
  }

  /** Adds a memory line the user confirmed (or typed). Sensitive details are refused. */
  async remember(userId: string, tenantId: string, input: { kind?: unknown; value?: unknown }): Promise<StoredMemory> {
    const kind = String(input.kind ?? '').toUpperCase() as MemoryKind;
    const value = typeof input.value === 'string' ? input.value.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    if (!MEMORY_KINDS.includes(kind)) throw new SearchChatError('VALIDATION', `kind must be one of ${MEMORY_KINDS.join(', ')}.`);
    if (!value) throw new SearchChatError('VALIDATION', 'value is required.');
    if (isSensitive(value)) throw new SearchChatError('VALIDATION', 'JobPilot does not remember personal details like visa status, health, family, age or current pay.');
    const existing = await this.memory(userId, tenantId);
    if (existing.length >= MAX_MEMORY) throw new SearchChatError('LIMIT', `Memory keeps up to ${MAX_MEMORY} lines; remove one first.`);
    const now = this.nowDate().toISOString();
    // One value per single-valued kind: a new minimum pay or work mode replaces the old one.
    if (['MIN_PAY', 'WORK_MODE', 'SENIORITY'].includes(kind)) await this.database.execute('DELETE FROM search_memory WHERE user_id = $1 AND tenant_id = $2 AND kind = $3', [userId, tenantId, kind]);
    const id = randomUUID();
    await this.database.execute(`INSERT INTO search_memory (id, user_id, tenant_id, kind, value, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6)
      ON CONFLICT (user_id, tenant_id, kind, value) DO UPDATE SET updated_at = excluded.updated_at`, [id, userId, tenantId, kind, value, now]);
    return (await this.memory(userId, tenantId)).find((item) => item.kind === kind && item.value === value)!;
  }

  async forget(userId: string, tenantId: string, memoryId: string): Promise<void> {
    const result = await this.database.execute('DELETE FROM search_memory WHERE id = $1 AND user_id = $2 AND tenant_id = $3', [memoryId, userId, tenantId]);
    if (!result.changes) throw new SearchChatError('NOT_FOUND', 'Memory line not found.');
  }

  async forgetAll(userId: string, tenantId: string): Promise<void> {
    await this.database.execute('DELETE FROM search_memory WHERE user_id = $1 AND tenant_id = $2', [userId, tenantId]);
  }

  // ---- Chats ----------------------------------------------------------------------------------------------------

  async chats(userId: string, tenantId: string): Promise<ChatSummary[]> {
    await this.purgeExpired();
    const rows = await this.database.query<{ id: string; title: string; proposalJson: string | null; updatedAt: string; expiresAt: string }>(`SELECT id, title,
      proposal_json AS "proposalJson", updated_at AS "updatedAt", expires_at AS "expiresAt" FROM search_chats WHERE user_id = $1 AND tenant_id = $2
      ORDER BY updated_at DESC LIMIT ${MAX_CHATS}`, [userId, tenantId]);
    return rows.map(({ proposalJson, ...row }) => ({ ...row, summary: proposalJson ? describe(JSON.parse(proposalJson) as Proposal) : '' }));
  }

  async start(userId: string, tenantId: string): Promise<{ id: string; proposal: Proposal; greeting: string }> {
    await this.purgeExpired();
    const count = await this.database.queryOne<{ count: number }>('SELECT COUNT(*) AS count FROM search_chats WHERE user_id = $1 AND tenant_id = $2', [userId, tenantId]);
    if (Number(count?.count ?? 0) >= MAX_CHATS) throw new SearchChatError('LIMIT', `You can keep up to ${MAX_CHATS} chats; delete an old one first.`);
    const memory = await this.memory(userId, tenantId);
    const proposal = proposalFromMemory(memory);
    const id = randomUUID();
    const now = this.nowDate().toISOString();
    const greeting = memory.length
      ? `Starting from what you've told me before: ${describe(proposal)}. What would you like this search to find?`
      : 'Tell me about the job you want: the role, where, remote or not, and anything to avoid. Add a minimum pay if you have one.';
    await this.database.execute(`INSERT INTO search_chats (id, user_id, tenant_id, title, proposal_json, created_at, updated_at, expires_at) VALUES ($1, $2, $3, 'New search', $4, $5, $5, $6)`,
      [id, userId, tenantId, JSON.stringify(proposal), now, this.expiry()]);
    await this.addMessage(userId, tenantId, id, 'ASSISTANT', greeting);
    return { id, proposal, greeting };
  }

  private async chat(userId: string, tenantId: string, chatId: string) {
    const row = await this.database.queryOne<{ id: string; title: string; proposalJson: string | null; expiresAt: string }>(`SELECT id, title, proposal_json AS "proposalJson",
      expires_at AS "expiresAt" FROM search_chats WHERE id = $1 AND user_id = $2 AND tenant_id = $3 AND expires_at > $4`, [chatId, userId, tenantId, this.nowDate().toISOString()]);
    if (!row) throw new SearchChatError('NOT_FOUND', 'Chat not found (chats are deleted after a period without messages).');
    return { ...row, proposal: row.proposalJson ? normalizeProposal(JSON.parse(row.proposalJson) as Proposal, EMPTY_PROPOSAL) : { ...EMPTY_PROPOSAL } };
  }

  async messages(userId: string, tenantId: string, chatId: string): Promise<{ proposal: Proposal; messages: Array<ChatTurn & { createdAt: string }>; expiresAt: string }> {
    const chat = await this.chat(userId, tenantId, chatId);
    const messages = await this.database.query<ChatTurn & { createdAt: string }>(`SELECT role, content, created_at AS "createdAt" FROM search_chat_messages
      WHERE chat_id = $1 AND user_id = $2 AND tenant_id = $3 ORDER BY seq ASC`, [chatId, userId, tenantId]);
    return { proposal: chat.proposal, messages, expiresAt: chat.expiresAt };
  }

  private async addMessage(userId: string, tenantId: string, chatId: string, role: ChatTurn['role'], content: string): Promise<void> {
    await this.database.execute(`INSERT INTO search_chat_messages (id, chat_id, user_id, tenant_id, seq, role, content, created_at)
      VALUES ($1, $2, $3, $4, (SELECT COALESCE(MAX(seq), 0) + 1 FROM search_chat_messages WHERE chat_id = $2), $5, $6, $7)`,
      [randomUUID(), chatId, userId, tenantId, role, content.slice(0, 4000), this.nowDate().toISOString()]);
  }

  /** One turn: store the user's message, ask the model (or the rules), store the reply and the updated proposal. */
  async send(userId: string, tenantId: string, chatId: string, message: unknown): Promise<TurnResult & { summary: string }> {
    if (typeof message !== 'string' || !message.trim()) throw new SearchChatError('VALIDATION', 'Type a message.');
    if (message.length > 2000) throw new SearchChatError('VALIDATION', 'Keep each message under 2,000 characters.');
    const chat = await this.chat(userId, tenantId, chatId);
    const { messages } = await this.messages(userId, tenantId, chatId);
    if (messages.length >= MAX_MESSAGES) throw new SearchChatError('LIMIT', 'This chat is long enough: save the search or start a new chat.');
    await this.addMessage(userId, tenantId, chatId, 'USER', message.trim());
    const userText = [...messages.filter((turn) => turn.role === 'USER').map((turn) => turn.content), message].join('\n');
    const memory = await this.memory(userId, tenantId);
    let result: TurnResult = { ...rulesTurn(message, chat.proposal), method: 'RULES' };
    const ai = await aiFor(this.deps.generation, userId);
    if (ai && await ai.budget.consume({ purpose: 'SEARCH_CHAT', userId }) === 'OK') {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ai.timeoutMs);
      try {
        const response = await ai.generator.generate(buildTurnRequest(memory, chat.proposal, messages, message.trim()), controller.signal);
        result = { ...parseTurn(response.text, chat.proposal, userText), method: 'AI' };
      } catch (error) {
        if (!(error instanceof GenerationUnavailableError) && !controller.signal.aborted) throw error;
        result = { ...result, reply: `${result.reply.replace(/ \(No AI model.*$/, '')} (The AI model did not answer, so I matched words simply.)` };
      } finally { clearTimeout(timer); }
    }
    // Suggestions the user already confirmed are not offered again.
    result.remember = result.remember.filter((item) => !memory.some((known) => known.kind === item.kind && known.value.toLowerCase() === item.value.toLowerCase()));
    const title = result.proposal.query || result.proposal.location ? describe(result.proposal).split(' · fit')[0].slice(0, 120) : chat.title;
    await this.database.execute('UPDATE search_chats SET proposal_json = $1, title = $2, updated_at = $3, expires_at = $4 WHERE id = $5 AND user_id = $6 AND tenant_id = $7',
      [JSON.stringify(result.proposal), title, this.nowDate().toISOString(), this.expiry(), chatId, userId, tenantId]);
    await this.addMessage(userId, tenantId, chatId, 'ASSISTANT', result.reply);
    return { ...result, summary: describe(result.proposal) };
  }

  /** The user adjusted the proposal by hand (the form under the chat). */
  async updateProposal(userId: string, tenantId: string, chatId: string, input: Partial<Record<keyof Proposal, unknown>>): Promise<Proposal> {
    const chat = await this.chat(userId, tenantId, chatId);
    const proposal = normalizeProposal(input, chat.proposal);
    await this.database.execute('UPDATE search_chats SET proposal_json = $1, updated_at = $2, expires_at = $3 WHERE id = $4 AND user_id = $5 AND tenant_id = $6',
      [JSON.stringify(proposal), this.nowDate().toISOString(), this.expiry(), chatId, userId, tenantId]);
    return proposal;
  }

  /** Saves the chat's proposal as a real saved search (the only way a chat creates one). */
  async save(userId: string, tenantId: string, chatId: string, name: unknown): Promise<SavedSearch> {
    const { proposal } = await this.chat(userId, tenantId, chatId);
    const fallback = describe(proposal).split(' · fit')[0].slice(0, 100);
    return this.deps.scoring.createSearch(userId, tenantId, {
      name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 100) : fallback || 'My search',
      query: proposal.query, location: proposal.location, workMode: proposal.workMode, minScore: proposal.minScore,
      minPay: proposal.minPay, payCurrency: proposal.payCurrency, includeUnstatedPay: proposal.includeUnstatedPay, exclude: proposal.exclude,
    });
  }

  async remove(userId: string, tenantId: string, chatId: string): Promise<void> {
    const result = await this.database.execute('DELETE FROM search_chats WHERE id = $1 AND user_id = $2 AND tenant_id = $3', [chatId, userId, tenantId]);
    if (!result.changes) throw new SearchChatError('NOT_FOUND', 'Chat not found.');
  }
}
