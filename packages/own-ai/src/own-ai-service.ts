/**
 * Bring your own AI key (docs/features/own-ai-key.md).
 *
 * A user saves their own provider account (OpenAI, Gemini, Groq, OpenRouter, or a provider the operator added) and
 * JobPilot then uses it for that user's AI calls: scoring, drafting, screening answers, form mapping, outreach and
 * search chat, whether the request came from the web app, the Chrome extension, Telegram or the background worker.
 *
 * Rules:
 * - Providers come from a fixed list of public HTTPS endpoints (plus the operator's own additions). Users never type a
 *   URL, so a saved key can never make the server call its own network (SSRF).
 * - The key is encrypted with SecretBox (AES-256-GCM, bound to the owner) and never leaves this module in the clear:
 *   not in API responses, exports, logs or error messages. Only its last four characters are kept readable.
 * - A key is saved only after a real test call succeeds, so a typo is caught at once instead of in a background job.
 * - When the provider later refuses the key (HTTP 401/403), the key is marked REJECTED and the platform model takes
 *   over for that user, within their normal share, until they save a working key.
 * - Calls on a user's own key do not use the platform's daily budget, but have their own daily safety cap
 *   (JOBPILOT_OWN_AI_DAILY_CALLS) so a loop can never run up the user's bill.
 */
import type { DatabasePort, QueryExecutor } from '../../persistence/src/database-port.ts';
import { SecretBox } from '../../security/src/secret-box.ts';
import {
  GeminiTextGenerator, GenerationUnavailableError, isLocalOrPrivateHost, OpenAiCompatibleTextGenerator, utcDay,
  type AiCallScope, type AiUsage, type BudgetDecision, type CallBudget, type GenerationRequest, type GenerationResponse, type TextGenerationPort,
} from '../../generation/src/text-generation.ts';

/** Version of the data-use statement the user accepts; bump it when the wording changes. */
export const OWN_AI_DATA_USE_VERSION = 'own-ai-2026-12-14';
/** Per call. Hosted providers answer well within this; longer waits only hold up the worker. */
export const OWN_AI_TIMEOUT_MS = 20_000;

export type OwnAiKind = 'openai' | 'gemini' | 'openai-compatible';
export interface OwnAiProvider {
  id: string;
  label: string;
  kind: OwnAiKind;
  /** Base URL for OpenAI-style APIs; unused for Gemini (fixed Google endpoint). */
  baseUrl: string | null;
  /** Shown as a placeholder; the user types the model they want. */
  exampleModel: string;
  /** Where the user gets a key. */
  keyUrl: string | null;
}

/** Built-in providers: public HTTPS APIs that accept the structured-output request JobPilot sends. */
export const BUILT_IN_PROVIDERS: readonly OwnAiProvider[] = [
  { id: 'openai', label: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', exampleModel: 'gpt-4.1-mini', keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'gemini', label: 'Google Gemini', kind: 'gemini', baseUrl: null, exampleModel: 'gemini-3.5-flash-lite', keyUrl: 'https://aistudio.google.com/apikey' },
  { id: 'groq', label: 'Groq', kind: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', exampleModel: 'openai/gpt-oss-20b', keyUrl: 'https://console.groq.com/keys' },
  { id: 'openrouter', label: 'OpenRouter', kind: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', exampleModel: 'openai/gpt-4.1-mini', keyUrl: 'https://openrouter.ai/keys' },
];

/**
 * Operator additions: JOBPILOT_OWN_AI_EXTRA_PROVIDERS="id|Label|https://host/v1,id2|Label 2|https://host2/v1".
 * OpenAI-compatible only. The operator vouches for each endpoint; users still only pick from the list.
 * Throws on a malformed entry so a typo cannot silently drop a provider.
 */
export function parseExtraProviders(raw: string | undefined): OwnAiProvider[] {
  if (!raw?.trim()) return [];
  return raw.split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const [id, label, baseUrl] = entry.split('|').map((part) => part?.trim() ?? '');
    if (!/^[a-z0-9-]{2,30}$/.test(id ?? '')) throw new Error(`JOBPILOT_OWN_AI_EXTRA_PROVIDERS: "${id}" is not a valid id (a-z, 0-9, -).`);
    if (!label || label.length > 40) throw new Error(`JOBPILOT_OWN_AI_EXTRA_PROVIDERS: "${id}" needs a label of up to 40 characters.`);
    let url: URL;
    try { url = new URL(baseUrl ?? ''); } catch { throw new Error(`JOBPILOT_OWN_AI_EXTRA_PROVIDERS: "${id}" has an invalid URL.`); }
    // Plain http only for a model server on this machine or a private network that the operator runs.
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalOrPrivateHost(url.hostname))) {
      throw new Error(`JOBPILOT_OWN_AI_EXTRA_PROVIDERS: "${id}" must use https.`);
    }
    return { id, label, kind: 'openai-compatible' as const, baseUrl: url.href.replace(/\/+$/, ''), exampleModel: '', keyUrl: null };
  });
}

export interface OwnAiOptions {
  /** Encrypts keys; null turns the feature off (it never stores a key in the clear). */
  box: SecretBox | null;
  /** JOBPILOT_OWN_AI_KEYS=true. */
  enabled: boolean;
  /** Calls a day on one user's own key, all purposes together. */
  dailyCalls: number;
  providers: readonly OwnAiProvider[];
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export function ownAiOptionsFromEnv(env: Record<string, string | undefined> = process.env): OwnAiOptions {
  const box = SecretBox.fromEnv(env);
  const extra = parseExtraProviders(env.JOBPILOT_OWN_AI_EXTRA_PROVIDERS);
  const ids = new Set(BUILT_IN_PROVIDERS.map((provider) => provider.id));
  for (const provider of extra) if (ids.has(provider.id)) throw new Error(`JOBPILOT_OWN_AI_EXTRA_PROVIDERS: "${provider.id}" is already a built-in provider.`);
  const calls = Number(env.JOBPILOT_OWN_AI_DAILY_CALLS ?? 1000);
  return {
    box,
    enabled: env.JOBPILOT_OWN_AI_KEYS === 'true' && box !== null,
    dailyCalls: Number.isInteger(calls) && calls >= 1 ? calls : 1000,
    providers: [...BUILT_IN_PROVIDERS, ...extra],
  };
}

export type OwnAiErrorCode = 'DISABLED' | 'VALIDATION' | 'KEY_REJECTED' | 'MODEL_UNSUPPORTED' | 'PROVIDER_UNREACHABLE' | 'NOT_FOUND';
export class OwnAiError extends Error {
  readonly code: OwnAiErrorCode;
  constructor(code: OwnAiErrorCode, message: string) { super(message); this.code = code; }
}

/** What the user sees about their key. Never the key itself. */
export interface OwnAiView {
  available: boolean;
  providers: Array<Pick<OwnAiProvider, 'id' | 'label' | 'exampleModel' | 'keyUrl'>>;
  dataUseVersion: string;
  dailyCalls: number;
  key: null | {
    provider: string; providerLabel: string; model: string; keyEnding: string; status: 'ACTIVE' | 'REJECTED';
    rejectedAt: string | null; updatedAt: string; callsToday: number;
  };
}

export interface SaveOwnAiInput { provider?: unknown; model?: unknown; apiKey?: unknown; acceptDataUse?: unknown }

/** A loaded, decrypted key: only ever held in memory for one routing decision. */
export interface OwnAiSettings { userId: string; provider: OwnAiProvider; model: string; apiKey: string }

interface Row {
  userId: string; tenantId: string; provider: string; model: string; apiKeyEnc: string; keyLast4: string;
  status: 'ACTIVE' | 'REJECTED'; rejectedAt: string | null; updatedAt: string;
}

const MODEL_PATTERN = /^[A-Za-z0-9._:/@-]{1,200}$/;
/** Printable ASCII, no spaces: every provider's key format fits, and pasted whitespace or line breaks are refused. */
const KEY_PATTERN = /^[\x21-\x7e]{16,400}$/;
const aad = (tenantId: string, userId: string) => `own-ai-key:${tenantId}:${userId}`;

/** A tiny structured request that proves the key works and the model accepts JobPilot's JSON-schema output. */
export const CONNECTION_CHECK: GenerationRequest = {
  purpose: 'PAGE_KIND', promptVersion: 'own-ai-check-v1', maxOutputTokens: 200,
  systemInstruction: 'You answer with JSON only.',
  userContent: 'Reply with {"ok": true}.',
  responseSchema: { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
};

export class OwnAiKeyService {
  readonly #database: DatabasePort;
  readonly #options: OwnAiOptions;
  readonly #now: () => Date;

  constructor(database: DatabasePort, options: OwnAiOptions) {
    this.#database = database;
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
  }

  get enabled(): boolean { return this.#options.enabled && this.#options.box !== null; }
  get dailyCalls(): number { return this.#options.dailyCalls; }

  provider(id: unknown): OwnAiProvider | null {
    return typeof id === 'string' ? this.#options.providers.find((provider) => provider.id === id) ?? null : null;
  }

  async view(userId: string): Promise<OwnAiView> {
    const row = this.enabled ? await this.#row(userId) : null;
    const callsToday = row ? Number((await this.#database.queryOne<{ calls: number }>('SELECT calls FROM ai_call_usage WHERE day = $1 AND scope = $2',
      [utcDay(this.#now()), `own:${userId}`]))?.calls ?? 0) : 0;
    return {
      available: this.enabled,
      providers: this.enabled ? this.#options.providers.map(({ id, label, exampleModel, keyUrl }) => ({ id, label, exampleModel, keyUrl })) : [],
      dataUseVersion: OWN_AI_DATA_USE_VERSION,
      dailyCalls: this.#options.dailyCalls,
      key: row ? {
        provider: row.provider, providerLabel: this.provider(row.provider)?.label ?? row.provider, model: row.model, keyEnding: row.keyLast4,
        status: row.status, rejectedAt: row.rejectedAt, updatedAt: row.updatedAt, callsToday,
      } : null,
    };
  }

  /**
   * Validates, tests with one real call, then encrypts and stores. Nothing is stored when the test fails.
   * The test call counts toward the user's own-key cap like any other call.
   */
  async save(userId: string, tenantId: string, input: SaveOwnAiInput): Promise<OwnAiView> {
    if (!this.enabled) throw new OwnAiError('DISABLED', 'Using your own AI key is not available on this JobPilot server.');
    const provider = this.provider(input.provider);
    if (!provider) throw new OwnAiError('VALIDATION', 'Choose a provider from the list.');
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    if (!MODEL_PATTERN.test(model) || (provider.kind === 'gemini' && !/^[a-z0-9.-]+$/i.test(model))) {
      throw new OwnAiError('VALIDATION', 'Enter the model name exactly as your provider lists it.');
    }
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    if (!KEY_PATTERN.test(apiKey)) throw new OwnAiError('VALIDATION', 'That does not look like an API key. Paste the whole key, without spaces.');
    if (input.acceptDataUse !== true) {
      throw new OwnAiError('VALIDATION', `Confirm that your facts and job details may be sent to ${provider.label} under your own account with them.`);
    }
    const settings: OwnAiSettings = { userId, provider, model, apiKey };
    const budget = new OwnKeyCallBudget(this.#database, userId, this.#options.dailyCalls, this.#now);
    if (await budget.consume({ purpose: 'PAGE_CHECK', userId }) !== 'OK') {
      throw new OwnAiError('VALIDATION', 'Your own key has reached its daily safety limit. Try again after midnight UTC.');
    }
    await this.check(settings);
    const box = this.#options.box as SecretBox;
    const now = this.#now().toISOString();
    await this.#database.execute(`INSERT INTO own_ai_keys (user_id, tenant_id, provider, model, api_key_enc, key_last4, status, rejected_at,
        data_use_accepted_at, data_use_version, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', NULL, $7, $8, $7, $7)
      ON CONFLICT (user_id) DO UPDATE SET tenant_id = excluded.tenant_id, provider = excluded.provider, model = excluded.model,
        api_key_enc = excluded.api_key_enc, key_last4 = excluded.key_last4, status = 'ACTIVE', rejected_at = NULL,
        data_use_accepted_at = excluded.data_use_accepted_at, data_use_version = excluded.data_use_version, updated_at = excluded.updated_at`,
    [userId, tenantId, provider.id, model, box.encrypt(apiKey, aad(tenantId, userId)), apiKey.slice(-4), now, OWN_AI_DATA_USE_VERSION]);
    return this.view(userId);
  }

  /** Removes the key; the platform model (if any) is used again. */
  async remove(userId: string, tenantId: string): Promise<void> {
    const result = await this.#database.execute('DELETE FROM own_ai_keys WHERE user_id = $1 AND tenant_id = $2', [userId, tenantId]);
    if (!result.changes) throw new OwnAiError('NOT_FOUND', 'You have no AI key saved.');
  }

  /**
   * One real call with these settings. Errors are worded for the user and never echo the provider's response body
   * (which can repeat the prompt or the key).
   */
  async check(settings: OwnAiSettings): Promise<void> {
    const generator = this.generator(settings);
    let response: GenerationResponse;
    try {
      response = await generator.generate(CONNECTION_CHECK, AbortSignal.timeout(OWN_AI_TIMEOUT_MS));
    } catch (error) {
      const status = error instanceof GenerationUnavailableError ? error.status : null;
      if (status === 401 || status === 403) throw new OwnAiError('KEY_REJECTED', `${settings.provider.label} refused this key. Check that it is correct and active.`);
      if (status === 400 || status === 404 || status === 422) {
        throw new OwnAiError('MODEL_UNSUPPORTED', `${settings.provider.label} did not accept model "${settings.model}" for structured answers. Check the name, or pick a model that supports JSON schema output.`);
      }
      if (status === 429) throw new OwnAiError('PROVIDER_UNREACHABLE', `${settings.provider.label} says this key is over its rate or credit limit.`);
      throw new OwnAiError('PROVIDER_UNREACHABLE', `Could not reach ${settings.provider.label}. Try again in a minute.`);
    }
    let ok = false;
    try { ok = (JSON.parse(response.text) as { ok?: unknown })?.ok === true; } catch { ok = false; }
    if (!ok) throw new OwnAiError('MODEL_UNSUPPORTED', `Model "${settings.model}" did not return the structured answer JobPilot needs. Pick a model that supports JSON schema output.`);
  }

  /** The generator for one user's settings. */
  generator(settings: OwnAiSettings): TextGenerationPort {
    const fetchImpl = this.#options.fetchImpl;
    if (settings.provider.kind === 'gemini') return new GeminiTextGenerator({ apiKey: settings.apiKey, model: settings.model, fetchImpl });
    return new OpenAiCompatibleTextGenerator({
      flavor: settings.provider.kind === 'openai' ? 'openai' : 'openai-compatible',
      baseUrl: settings.provider.baseUrl as string, model: settings.model, apiKey: settings.apiKey, fetchImpl,
    });
  }

  /** The decrypted ACTIVE key for routing, or null (no key, REJECTED, provider removed by the operator, or undecryptable). */
  async activeSettings(userId: string): Promise<OwnAiSettings | null> {
    if (!this.enabled) return null;
    const row = await this.#row(userId);
    if (!row || row.status !== 'ACTIVE') return null;
    const provider = this.provider(row.provider);
    if (!provider) return null;
    try {
      return { userId, provider, model: row.model, apiKey: (this.#options.box as SecretBox).decrypt(row.apiKeyEnc, aad(row.tenantId, userId)) };
    } catch {
      // Encryption key lost or rotated without JOBPILOT_DATA_ENCRYPTION_KEY_PREVIOUS: treat as no key; the user re-enters it.
      return null;
    }
  }

  /** The provider refused the key during normal use: stop using it until the user saves a working one. */
  async markRejected(userId: string): Promise<void> {
    const now = this.#now().toISOString();
    await this.#database.execute(`UPDATE own_ai_keys SET status = 'REJECTED', rejected_at = $2, updated_at = $2 WHERE user_id = $1 AND status = 'ACTIVE'`, [userId, now]);
  }

  /**
   * Re-encrypts saved keys made with an older data key (scripts/rotate-data-key.ts). Unreadable keys are counted, not
   * deleted: the rotation script then refuses to report success, so the previous key is not dropped too early.
   */
  async rotateEncryption(options: { dryRun?: boolean } = {}): Promise<{ checked: number; rotated: number; unreadable: number }> {
    const box = this.#options.box;
    const report = { checked: 0, rotated: 0, unreadable: 0 };
    if (!box) return report;
    const rows = await this.#database.query<Pick<Row, 'userId' | 'tenantId' | 'apiKeyEnc'>>(
      'SELECT user_id AS "userId", tenant_id AS "tenantId", api_key_enc AS "apiKeyEnc" FROM own_ai_keys');
    for (const row of rows) {
      report.checked++;
      if (!box.needsRotation(row.apiKeyEnc)) continue;
      let plain: string;
      try { plain = box.decrypt(row.apiKeyEnc, aad(row.tenantId, row.userId)); } catch { report.unreadable++; continue; }
      if (options.dryRun) { report.rotated++; continue; }
      report.rotated += (await this.#database.execute('UPDATE own_ai_keys SET api_key_enc = $1 WHERE user_id = $2 AND api_key_enc = $3',
        [box.encrypt(plain, aad(row.tenantId, row.userId)), row.userId, row.apiKeyEnc])).changes;
    }
    return report;
  }

  async #row(userId: string): Promise<Row | null> {
    return (await this.#database.queryOne<Row>(`SELECT user_id AS "userId", tenant_id AS "tenantId", provider, model, api_key_enc AS "apiKeyEnc",
      key_last4 AS "keyLast4", status, rejected_at AS "rejectedAt", updated_at AS "updatedAt" FROM own_ai_keys WHERE user_id = $1`, [userId])) ?? null;
  }
}

/**
 * The daily safety cap on one user's own key: one row `own:<userId>` in ai_call_usage, so the API and the worker
 * share the count. It never touches the platform's total or the user's platform share.
 */
export class OwnKeyCallBudget implements CallBudget {
  readonly limit: number;
  readonly perUserLimit: number;
  readonly #database: DatabasePort;
  readonly #userId: string;
  readonly #now: () => Date;

  constructor(database: DatabasePort, userId: string, dailyCalls: number, now: () => Date = () => new Date()) {
    this.#database = database; this.#userId = userId; this.limit = dailyCalls; this.perUserLimit = dailyCalls; this.#now = now;
  }

  get #scope(): string { return `own:${this.#userId}`; }

  async consume(_scope: AiCallScope): Promise<BudgetDecision> {
    const day = utcDay(this.#now());
    let taken = false;
    await this.#database.transaction(async (tx: QueryExecutor) => {
      await tx.execute('INSERT INTO ai_call_usage (day, scope, calls) VALUES ($1, $2, 0) ON CONFLICT (day, scope) DO NOTHING', [day, this.#scope]);
      taken = (await tx.execute('UPDATE ai_call_usage SET calls = calls + 1 WHERE day = $1 AND scope = $2 AND calls < $3', [day, this.#scope, this.limit])).changes === 1;
    });
    return taken ? 'OK' : 'USER_LIMIT';
  }

  async standing(_userId: string): Promise<BudgetDecision> {
    const row = await this.#database.queryOne<{ calls: number }>('SELECT calls FROM ai_call_usage WHERE day = $1 AND scope = $2', [utcDay(this.#now()), this.#scope]);
    return Number(row?.calls ?? 0) >= this.limit ? 'USER_LIMIT' : 'OK';
  }

  async usage(): Promise<AiUsage> {
    const day = utcDay(this.#now());
    const row = await this.#database.queryOne<{ calls: number }>('SELECT calls FROM ai_call_usage WHERE day = $1 AND scope = $2', [day, this.#scope]);
    const used = Number(row?.calls ?? 0);
    return { day, used, limit: this.limit, perUserLimit: this.limit, byPurpose: {}, usersAtLimit: used >= this.limit ? 1 : 0 };
  }
}

/**
 * Wraps a user's generator: when the provider refuses the key (401/403) during normal use, the key is marked REJECTED
 * so later calls go to the platform model instead of failing again. The error still propagates: this call falls back.
 */
export class RejectionWatchingGenerator implements TextGenerationPort {
  readonly #inner: TextGenerationPort;
  readonly #onRejected: () => Promise<void>;
  constructor(inner: TextGenerationPort, onRejected: () => Promise<void>) { this.#inner = inner; this.#onRejected = onRejected; }
  get model(): string { return this.#inner.model; }
  async generate(request: GenerationRequest, signal: AbortSignal): Promise<GenerationResponse> {
    try { return await this.#inner.generate(request, signal); }
    catch (error) {
      if (error instanceof GenerationUnavailableError && (error.status === 401 || error.status === 403)) await this.#onRejected().catch(() => undefined);
      throw error;
    }
  }
}
