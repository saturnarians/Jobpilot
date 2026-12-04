# Prefill rehearsal and grounded AI drafting

**Status:** Implemented on `feat/stagehand-prefill-and-grounded-generation`; not wired to an HTTP route or UI yet.
**Decisions:** ADR-0001 (APPROVAL_REQUIRED mode), ADR-0002 (single instance, no new infrastructure), `docs/automation-safety.md`, `docs/llm-strategy.md`.

## 1. What this adds

| Piece | Where | What it does |
|---|---|---|
| Field planner | `packages/browser-prefill/src/field-plan.ts` | Pure rules deciding what goes into each field. Same label matching as the extension's click-to-fill (a parity test runs both). |
| Rehearsal use case | `packages/browser-prefill/src/prefill-rehearsal.ts` | Consent, portal allowlist, challenge handoff, fill, read-back verification, report, screenshot. Never submits. |
| Stagehand adapter | `packages/browser-prefill/src/stagehand-session.ts` | `BrowserSession` port on Stagehand v4's local Chrome driver. Loaded lazily. |
| Developer CLI | `scripts/prefill-rehearsal.ts` (`pnpm prefill:rehearse`) | Rehearse one real Greenhouse/Lever posting from your own machine. |
| Grounded generation | `packages/generation/src/text-generation.ts` | `TextGenerationPort`, Gemini REST adapter, grounding validator, budget, template fallback. Wired into the tailored-CV and cover-letter routes. |
| Registry | `packages/automation/src/adapter-registry.ts` | `greenhouse-rehearsal` and `lever-rehearsal`, registered `DISABLED`, `supportsSubmit: false`. |

## 2. Why a rehearsal, not an auto-submit

The extension's click-to-fill (PR #21) fills the form in the candidate's own browser. The server-side rehearsal fills a copy of the public form in a browser JobPilot controls, so it can run in the background and produce a review report before the candidate opens the form. The candidate still submits on the employer site. Submitting from the server stays behind IA-5: a per-portal authorization review, a trusted confirmation signal and `SUBMISSION_UNKNOWN` handling (docs/automation-safety.md §7, §13).

Structural guarantee: the `BrowserSession` port has no click, key-press or submit operation, and a test fails if the Stagehand adapter gains one. The integration test serves a form and asserts it received zero POSTs.

## 3. Rules the planner enforces

- Only **confirmed** facts are used; an unconfirmed match becomes `NEEDS_USER_INPUT`.
- Sensitive questions (salary, visa, eligibility, demographics, health, criminal record…) use the same `SENSITIVE_QUESTION` rule as screening-answer drafting and are always the candidate's.
- Passwords are never filled. Checkboxes and radios (declarations, consents) are never ticked.
- Uploads only use an approved CV export; the cover-letter field only uses approved letter text.
- Existing values are never overwritten. Hidden fields (honeypots) are not listed.
- Every filled value is read back; a value the page changed or cleared becomes `NEEDS_USER_INPUT`.

## 4. When it stops

| Condition | Result |
|---|---|
| No valid `PREFILL_REHEARSAL_NO_SUBMIT` consent for this user and session (30-minute window) | `BLOCKED`, browser never opened |
| URL is not an exact Greenhouse/Lever host over HTTPS, or has credentials/port | `BLOCKED` |
| Adapter not listed in `JOBPILOT_PREFILL_ADAPTERS` | `BLOCKED` |
| Page redirects off the portal | `BLOCKED` |
| Visible CAPTCHA/Turnstile/hCaptcha, or a password field (sign-in wall) | `BLOCKED` with screenshot; never solved |
| Required field the plan cannot fill | `NEEDS_USER_INPUT` |
| Browser error | `FAILED`, "Nothing was submitted" |

## 5. AI involvement and privacy

- **Field locator (optional, off by default).** With `JOBPILOT_PREFILL_AI_MODEL` set, Stagehand's `observe()` is asked where a confirmed fact *key* goes (for example "full name"). It returns a selector; the value is written locally and never sent. A located field is used only if it is an empty, non-sensitive text field the rules left unmatched. Max 10 lookups per run.
- **Drafting.** Only facts the candidate linked to this job's requirements are sent, with the job text fenced as untrusted data. Every bullet or paragraph must cite linked fact ids; items citing unknown ids or containing numbers absent from the cited facts are dropped. If nothing survives, or the provider is off, slow, over budget or returns malformed output, the existing deterministic template is used and the material says so. Materials keep `NEEDS_USER_REVIEW` and record `generator` (model, prompt version, tokens).
- Generation is off unless `JOBPILOT_LLM_PROVIDER=gemini`, a key, an explicit model and `JOBPILOT_LLM_DATA_USE_REVIEWED=true` are all set.

## 6. Trade-offs

- **Deterministic first.** Label rules handle Greenhouse/Lever's standard fields with no model cost and no data leaving the server. The AI locator covers oddly labelled custom fields at the cost of a model call and a less predictable placement, so it is opt-in and flagged `(AI)` in the report.
- **Server browser vs candidate browser.** The rehearsal can run unattended and is testable in CI, but it cannot reuse the candidate's signed-in sessions, so it only targets public forms. Login-gated portals stay with the extension.
- **Stagehand (MIT) instead of Skyvern (AGPL).** Native TypeScript, Playwright-like API, no copyleft obligations for a hosted product.
- **In-memory daily LLM budget.** Correct for the single API instance under ADR-0002; must move to persistence if the API is ever scaled out. Per-job budgets remain enforced in the database.

## 7. Try it locally (Fedora)

```bash
sudo dnf install chromium            # or Google Chrome
pnpm install
cat > ~/jobpilot-facts.json <<'JSON'
[{ "key": "full name", "value": "Your Name", "verified": true },
 { "key": "email", "value": "you@example.com", "verified": true },
 { "key": "linkedin", "value": "https://linkedin.com/in/you", "verified": true }]
JSON
JOBPILOT_CHROME_PATH=/usr/bin/chromium-browser pnpm prefill:rehearse \
  --url https://jobs.lever.co/<company>/<posting-id> --facts ~/jobpilot-facts.json --headful --i-consent
```

The report marks each field `OK` (filled and verified), `YOU` (your answer needed) or `-` (skipped). A screenshot is saved next to the facts file. Nothing is submitted.

## 8. Not done yet

1. HTTP route and persisted consent/run records (`POST /api/v1/instant-apply/sessions/:id/prefill-rehearsals`), reusing the outbox worker so runs survive restarts.
2. Session-page UI showing the report and screenshot; handing the approved plan to the extension so it fills the candidate's own tab identically.
3. Fixtures captured from real Greenhouse and Lever forms, and a manual check against live postings, before either adapter leaves `DISABLED`.
4. Chromium in the production Docker image (only needed once the route exists).
5. Quality evaluation of AI drafts against the template baseline before enabling generation for users.
