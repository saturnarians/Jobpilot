# JobPilot LLM Strategy

**Status:** `TextGenerationPort` and a Gemini REST adapter are implemented for tailored-CV and cover-letter drafts (`packages/generation`, see `docs/features/prefill-rehearsal.md`). Off unless explicitly configured; deterministic templates remain the default and the fallback.
**Decision principle:** deterministic first, optional LLM where language understanding creates measurable value.

## Current implementation truth

`packages/matching/src/matching.ts` currently uses explainable keyword/preference scoring and template-based cover-letter drafting from explicit profile facts. Session drafts for `TAILORED_CV` and `COVER_LETTER` can optionally use `packages/generation/src/text-generation.ts`: only facts linked to the job are sent, every item must cite linked fact ids, items with untraceable numbers are dropped, and any failure falls back to the template. Matching and screening answers stay deterministic. No provider is configured by default. The interview-outcome service currently consumes a typed detection input; it does not read mailboxes or call an LLM.

## Recommended MVP approach

- Keep matching, eligibility, consent, authorization, application state transitions, idempotency, and high-confidence recording policy deterministic.
- Introduce a provider-neutral text-generation port and configure one provider server-side. Do not bind domain logic directly to a vendor SDK.
- Use an LLM only for tailored writing grounded in approved profile facts, structured extraction of outcome candidates from minimized email evidence, and interpretation of ambiguous job text.
- Require JSON/schema validation for extraction, retain provenance, and send low-confidence cases to review. LLM output must never directly authorize submission or override safety rules.
- If no API key is configured, timeouts occur, or a spend limit is reached, use deterministic templates/rules and tell the user that advanced generation is unavailable.
- Never send a full CV or full email body by default. Minimize/redact inputs and disclose provider processing. Free API tiers may have different data-use terms; do not send sensitive candidate or mailbox data through a free tier until its current terms and privacy suitability have been reviewed.

## Candidate provider and price estimate (not yet integrated)

Google's official Gemini API pricing page lists **Gemini 3.1 Flash-Lite** at **$0.25 per 1 million input tokens** and **$1.50 per 1 million output tokens** on the paid Standard tier. Prices can change; recheck the official pricing page before implementation and launch: https://ai.google.dev/gemini-api/docs/pricing

Illustrative text-only cost, excluding retries, cached tokens, search grounding, storage, taxes, and hosting:

| Workload | Input tokens | Output tokens | Estimated cost per call | 1,000 calls |
|---|---:|---:|---:|---:|
| Short outcome extraction | 2,000 | 100 | $0.00065 | $0.65 |
| Tailored application draft | 6,000 | 1,500 | $0.00375 | $3.75 |
| Larger draft / rewrite | 10,000 | 2,000 | $0.00550 | $5.50 |

Formula: `(input_tokens × input_price + output_tokens × output_price) / 1,000,000`.

These are planning estimates, not a commitment to use Gemini. The free tier is not automatically the right choice for private CV/mailbox data; review its data-use terms before use. Paid-tier pricing and provider data handling must be confirmed against current official terms before credentials are configured.

## Required controls before enabling an LLM

1. Server-side API key only; never expose it in the browser or logs.
2. Per-user quotas, bounded input/output tokens, request timeout, bounded retries, and a hard monthly budget.
3. Record model/provider, prompt/schema version, token counts, latency, and estimated cost without logging private prompts or raw email content.
4. Validate structured output, reject unsupported claims, and tie every generated qualification claim to explicit profile facts.
5. Treat job descriptions and email content as untrusted data and defend against prompt injection.
6. Add mocked provider tests for schema failures, timeouts, rate limits, budget caps, malformed output, and safe fallback.
7. Evaluate output quality and false-positive rates against labeled fixtures before using LLM output to support outcome classification.
8. Keep the high-confidence threshold and final recording decision in deterministic domain code; an LLM can propose a candidate outcome, not grant itself permission to record it.

## Implementation sequence

1. Define a small `TextGenerationPort` and a typed request/response schema.
2. Add one provider adapter behind the port after provider/privacy choice is approved.
3. Add a deterministic fallback and per-user/global cost guard.
4. Use the port for optional draft enhancement first; compare against the current deterministic baseline.
5. Add outcome-message extraction only after Gmail/Outlook adapters, consent, minimization, and labeled evaluation fixtures exist.
6. Enable in an opt-in pilot, monitor cost and correction/false-positive rates, and allow immediate disablement by configuration.

## Checking pasted links

A pasted link without schema.org `JobPosting` data is checked before it becomes a job. With a model configured, the model says whether the page is one job, a list of jobs or something else (`packages/extraction/src/page-kind.ts`): one call per pasted link, counted in the user's share and the [daily limit](operations/ai-budget.md). With no model, no answer or no budget left, fixed rules decide (`notAJobReason`). The user can overrule a refusal. JobPilot's own listed jobs are never checked.

## Providers (2026-12)

One setting chooses the model; the grounding rules, validation and template fallback are the same for all of them.

| `JOBPILOT_LLM_PROVIDER` | Example model | Notes |
|---|---|---|
| `gemini` | `gemini-3.5-flash-lite` | Key in `JOBPILOT_LLM_API_KEY`. Google closes older models to new keys (`gemini-2.5-flash` answers 404). |
| `openai` | `gpt-4.1-mini` | Paid. Key in `JOBPILOT_LLM_API_KEY`. |
| `ollama` | `llama3.1:8b`, `qwen2.5:7b` | Local and free: `ollama serve`, then `ollama pull <model>`. Default URL `http://127.0.0.1:11434/v1`. |
| `llamacpp` | the GGUF your server loads | Local and free: `llama-server -m model.gguf --port 8080`. Default URL `http://127.0.0.1:8080/v1`. |
| `openai-compatible` | any | Groq, OpenRouter, vLLM, LM Studio… Set `JOBPILOT_LLM_BASE_URL`. |

Rules:

- **Hosted providers** need `JOBPILOT_LLM_DATA_USE_REVIEWED=true`, because candidate facts leave your machine. A
  server on this machine or a private network (loopback, 10/8, 172.16/12, 192.168/16, `*.local`, or a Docker
  service name such as `http://ollama:11434/v1`) keeps the data there and does not.
- **Plain `http://`** is refused for anything but local or private addresses, so prompts and keys never cross the
  internet unencrypted.
- **Fit scoring** (`JOB_FIT`, [recommendations](features/recommendations.md)) uses the same model and daily
  budget. It sends target titles, skills and a short summary, never contact details, and is further capped per user
  by `JOBPILOT_AI_SCORES_PER_USER_PER_DAY`.
- **Field mapping** (`FIELD_MAP`, [AI form filling](features/ai-form-fill.md)), with `JOBPILOT_PREFILL_AI_MAPPING=true`: one
  call per form, sending field labels and fact *names* only, never values.
- **Open-question drafting** (`SCREENING_ANSWERS`, [AI form filling](features/ai-form-fill.md)), with
  `JOBPILOT_PREFILL_AI_DRAFTS=true`: one call per form for open-ended questions nothing else answered. It sends
  confirmed fact values and the posting, so it only runs with the job's generation consent for screening answers.
- **A provider set but incomplete** (no model, a typo in the name) stops startup with a message. It never turns
  AI off silently.
- Local models get a 60-second default timeout (up to 120 s) instead of 15 s.

Check your setup with `pnpm doctor`; `pnpm doctor --network` also confirms a local server answers.

Trade-off: one OpenAI-compatible adapter instead of one per vendor. Nearly every server speaks this API, so it is
one code path to secure and test. Vendor-only features (Gemini's native schema mode) stay in the Gemini adapter.
