# Bring your own AI key

A user can save their own AI provider account on **Account → Your own AI key**. JobPilot then uses it for all of that user's AI work, wherever it starts: the web app, the Chrome extension, the Telegram bot, an MCP client, or the background worker (scores, pipeline fills). Their provider bills them directly, and the platform's shared daily AI budget no longer limits them.

Off by default. The operator turns it on with `JOBPILOT_OWN_AI_KEYS=true`; it also needs `JOBPILOT_DATA_ENCRYPTION_KEY` (without it the feature stays off, because keys are never stored unencrypted). It works with or without a platform model (`JOBPILOT_LLM_*`): with none, only users who add a key get AI; everyone else gets the non-AI fallbacks, as before.

## What it covers

Every call that goes through the model: fit scores, tailored CV and cover-letter drafts, screening answers, open-question drafts while filling, AI form mapping, warm-intro contacts and notes, search chat, the pasted-link check, and picking the next button on a form ([step-chooser.md](step-chooser.md); that one runs only on the user's own key). Operator switches still apply: `JOBPILOT_PREFILL_AI_DRAFTS`, `JOBPILOT_PREFILL_AI_MAPPING`, `JOBPILOT_AI_SCORES_PER_USER_PER_DAY` and the user's own generation consent work exactly as they do for the platform model.

## Providers

Users pick from a list; they never type a URL. That is what keeps a saved key from making the server call its own network (SSRF).

| id | Provider | Endpoint |
|---|---|---|
| `openai` | OpenAI | `https://api.openai.com/v1` |
| `gemini` | Google Gemini | `https://generativelanguage.googleapis.com/v1beta` (key in the `x-goog-api-key` header) |
| `groq` | Groq | `https://api.groq.com/openai/v1` |
| `openrouter` | OpenRouter | `https://openrouter.ai/api/v1` |

The operator can add more OpenAI-compatible providers with `JOBPILOT_OWN_AI_EXTRA_PROVIDERS=id|Label|https://host/v1,…` (for example `mistral|Mistral|https://api.mistral.ai/v1`). Plain `http` is accepted only for a private-network address the operator runs. The model must support JSON-schema structured output; the save test checks this.

## Saving a key

1. The user picks a provider, types the model name, pastes the key and ticks the data-use statement (their facts and job details go to that provider under their own account; version `own-ai-2026-12-14`, stored with the key).
2. JobPilot makes **one real test call** (a tiny structured request). Only if it succeeds is the key saved. Refused key → "refused this key"; wrong or unsupported model → "did not accept model …"; outage or rate limit → "could not reach". Provider responses are never echoed (they can repeat the prompt or the key).
3. The key is encrypted with `SecretBox` (AES-256-GCM, bound to `own-ai-key:<tenant>:<user>`), stored in `own_ai_keys` (migration 037), and never returned: the page shows the provider, model and last four characters only.

Saving is limited to 10 times an hour per user. Each save's test call counts toward the user's own-key cap.

## Routing and limits

`aiFromEnv()` (packages/composition/src/ai-runtime.ts) wraps the platform model with `forUser(userId)`. Every call site resolves once with `aiFor(config, userId)` and then uses only that result, so a call is always counted against the key that pays for it:

- **User with an ACTIVE key** → their provider, a 20-second timeout, and their own daily safety cap `JOBPILOT_OWN_AI_DAILY_CALLS` (default 1,000; the `own:<userId>` row in `ai_call_usage`, shared by the API and the worker). These calls never touch the platform total or the user's platform share.
- **Everyone else, and work without a user** → the platform model and its shared budget (docs/operations/ai-budget.md), or no AI if none is configured.

There is no cache: each call reads one row and decrypts it (microseconds next to a model call), so saving, removing or a rejected key takes effect at once in every process.

## When the provider later refuses the key

If a call gets HTTP 401 or 403 (key revoked, out of credit on some providers, deleted), the key is marked `REJECTED`, that call falls back as usual, and later calls use the platform model (within the user's normal share) until the user saves a working key. The account page says which key was refused and when.

## Who can see or change it

- Web session only. Personal access tokens (MCP, scripts) and extension tokens cannot reach `/api/v1/own-ai` (closed allowlists), and cross-site requests are refused (CSRF).
- Support access refuses all three routes: the key is the user's billing relationship with their provider.
- Data export lists the provider and model but never the key (`api_key` columns are excluded); account deletion removes the key and its usage row.
- `pnpm data-key:rotate` re-encrypts saved keys along with sensitive answers and refuses to report success if any key cannot be decrypted.

## API

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/v1/own-ai` | | `{ available, providers, dataUseVersion, dailyCalls, key }` (`key`: provider, model, keyEnding, status, rejectedAt, callsToday) |
| PUT | `/api/v1/own-ai` | `{ provider, model, apiKey, acceptDataUse: true }` | the same view; 400 validation, 409 switched off, 422 key refused or model unsupported, 502 provider unreachable |
| DELETE | `/api/v1/own-ai` | | the same view; 404 when no key is saved |

## Tests

`tests/own-ai.test.ts` (validation, encryption, routing, separate budgets, rejection, Gemini header, rotation, export, deletion) and `tests/own-ai-api.integration.test.ts` (real API process with a local provider: test-before-save, no key in responses, owner-only use through search chat, tokens and cross-site writes refused, rejection fallback, switched off). Support-access refusals are in `tests/support-access.integration.test.ts`.
