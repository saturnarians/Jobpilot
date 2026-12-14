/**
 * Wiring for remote apply (Telegram and MCP), shared by the API (which queues requests, serves the webhook and the
 * MCP-facing routes) and the worker (which advances requests, handles Telegram updates and sends notifications).
 */
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { SourceSuggestions } from '../../persistence/src/source-suggestions.ts';
import { RemoteApplyService } from '../../remote-apply/src/remote-apply-service.ts';
import type { InstantApplyService } from '../../instant-apply/src/instant-apply-service.ts';
import type { CandidateProfileService } from '../../candidate-profiles/src/candidate-profile-service.ts';
import type { PrefillRehearsalService } from '../../browser-prefill/src/prefill-service.ts';
import type { BillingService } from '../../billing/src/billing-service.ts';
import type { ExecutionSettingsService } from '../../execution/src/execution-settings.ts';
import { autopilotFlagsFromEnv } from '../../browser-prefill/src/autopilot.ts';
import { TelegramBotApi, type TelegramPort } from '../../telegram/src/telegram-api.ts';
import { ApiPersistence } from '../../persistence/src/api-persistence.ts';
import { screeningPairs } from '../../remote-apply/src/email-apply.ts';
import { TelegramLinkService } from '../../telegram/src/telegram-link-service.ts';
import { TelegramInbox } from '../../telegram/src/telegram-inbox.ts';
import { TelegramBot } from '../../telegram/src/telegram-bot.ts';
import { TelegramNotifier } from '../../telegram/src/telegram-notifier.ts';

export interface TelegramConfig {
  token: string;
  /** webhook: Telegram calls POST /api/v1/telegram/webhook (production). polling: the worker asks Telegram (local development). */
  mode: 'webhook' | 'polling';
  /** Sent by Telegram in X-Telegram-Bot-Api-Secret-Token on every webhook call; required in webhook mode. */
  webhookSecret: string | null;
  /** The bot's @username, for t.me deep links on the account page. */
  botUsername: string | null;
  appOrigin: string;
}

/** Null when the bot is not configured (JOBPILOT_TELEGRAM_BOT_TOKEN unset). Misconfiguration fails at startup. */
export function telegramConfigFromEnv(env: Record<string, string | undefined> = process.env): TelegramConfig | null {
  const token = env.JOBPILOT_TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return null;
  const production = env.NODE_ENV === 'production';
  const mode = (env.JOBPILOT_TELEGRAM_MODE?.trim() || (production ? 'webhook' : 'polling')) as TelegramConfig['mode'];
  if (mode !== 'webhook' && mode !== 'polling') throw new Error('JOBPILOT_TELEGRAM_MODE must be webhook or polling.');
  const webhookSecret = env.JOBPILOT_TELEGRAM_WEBHOOK_SECRET?.trim() || null;
  if (webhookSecret && !/^[A-Za-z0-9_-]{32,256}$/.test(webhookSecret)) throw new Error('JOBPILOT_TELEGRAM_WEBHOOK_SECRET must be 32-256 letters, digits, _ or - (openssl rand -hex 32).');
  if (mode === 'webhook' && !webhookSecret) throw new Error('Set JOBPILOT_TELEGRAM_WEBHOOK_SECRET for the Telegram webhook (openssl rand -hex 32).');
  const botUsername = env.JOBPILOT_TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, '') || null;
  if (botUsername && !/^[A-Za-z0-9_]{5,32}$/.test(botUsername)) throw new Error('JOBPILOT_TELEGRAM_BOT_USERNAME is not a valid bot username.');
  return { token, mode, webhookSecret, botUsername, appOrigin: env.APP_ORIGIN || 'http://127.0.0.1:3000' };
}

export function createRemoteApplyRuntime(store: DatabasePort, deps: {
  instantApply: Pick<InstantApplyService, 'createIntake' | 'getSession'>;
  candidateProfiles: Pick<CandidateProfileService, 'getSessionProfile' | 'list' | 'selectForSession'>;
  prefill: Pick<PrefillRehearsalService, 'request' | 'get' | 'screenshot' | 'byIdempotencyKey'>;
  billing: Pick<BillingService, 'assertWithinLimit'>;
  executionSettings: Pick<ExecutionSettingsService, 'getPreference'>;
  onError?: (error: unknown) => void;
  /** Tests pass a fake Telegram. */
  telegramApi?: TelegramPort;
}, env: Record<string, string | undefined> = process.env) {
  const suggestions = new SourceSuggestions(store);
  const remoteApply = new RemoteApplyService(store, {
    instantApply: deps.instantApply, candidateProfiles: deps.candidateProfiles, prefill: deps.prefill, billing: deps.billing,
    // The same operator switches as autopilot submit: JOBPILOT_AUTOPILOT_SUBMIT=true and the portal listed.
    submitEnabledFor: (adapterId) => { const flags = autopilotFlagsFromEnv(env); return flags.submit && flags.submitAdapters.has(adapterId); },
    userAllowsApprovedSubmit: async (userId, tenantId) => (await deps.executionSettings.getPreference(userId, tenantId)).mode !== 'MANUAL',
    onError: deps.onError,
    suggestSource: (sourceUrl) => suggestions.suggestQuietly(sourceUrl),
    drafts: (() => {
      const persistence = new ApiPersistence(store);
      return {
        forRun: async (userId: string, tenantId: string, sessionId: string, run: { createdAt: string; completedAt: string | null }) =>
          (await persistence.listDraftedAnswersBetween(sessionId, userId, tenantId, run.createdAt, run.completedAt ?? new Date().toISOString()))
            .map((material) => ({ id: material.id, answers: screeningPairs(material.content) })).filter((draft) => draft.answers.length),
        approve: async (userId: string, tenantId: string, ids: string[]) => {
          const now = new Date().toISOString();
          for (const id of ids) await persistence.updateMaterialReview(id, userId, tenantId, 'APPROVED', now);
        },
      };
    })(),
  });
  const links = new TelegramLinkService(store);
  const config = telegramConfigFromEnv(env);
  if (!config) return { remoteApply, links, telegram: null };
  const api = deps.telegramApi ?? new TelegramBotApi(config.token);
  const inbox = new TelegramInbox(store);
  const bot = new TelegramBot({ api, links, remoteApply, appOrigin: config.appOrigin });
  const notifier = new TelegramNotifier({ api, links, remoteApply, appOrigin: config.appOrigin });
  return { remoteApply, links, telegram: { config, api, inbox, bot, notifier } };
}
