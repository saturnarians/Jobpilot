# Prefill rehearsal and grounded AI drafting

**Status:** Rehearsal engine merged in PR #23. HTTP API, durable worker and session-page UI added on `feat/prefill-rehearsal-api-ui`. Both adapters stay `DISABLED` in the registry and are enabled per deployment.
**Decisions:** ADR-0001 (APPROVAL_REQUIRED mode), ADR-0002 (single instance, no new infrastructure), `docs/automation-safety.md`, `docs/llm-strategy.md`.

## 1. What this adds

| Piece | Where | What it does |
|---|---|---|
| Field planner | `packages/browser-prefill/src/field-plan.ts` | Pure rules deciding what goes into each field. Same label matching as the extension's click-to-fill (a parity test runs both). |
| Rehearsal use case | `packages/browser-prefill/src/prefill-rehearsal.ts` | Consent, portal allowlist, challenge handoff, fill, read-back verification, report, screenshot. Never submits. |
| Stagehand adapter | `packages/browser-prefill/src/stagehand-session.ts` | `BrowserSession` port on Stagehand v4's local Chrome driver. Loaded lazily. |
| Developer CLI | `scripts/prefill-rehearsal.ts` (`pnpm prefill:rehearse`) | Rehearse one real Greenhouse/Lever posting from your own machine. |
| Grounded generation | `packages/generation/src/text-generation.ts` | `TextGenerationPort`, Gemini REST adapter, grounding validator, budget, template fallback. Wired into the tailored-CV and cover-letter routes. |
| Registry | `packages/automation/src/adapter-registry.ts` | `greenhouse-rehearsal`, `lever-rehearsal`, `ashby-rehearsal`, `workable-rehearsal` and `generic-rehearsal` ([AI form filling](ai-form-fill.md)), registered `DISABLED`, `supportsSubmit: false`. |

## 2. Why a rehearsal, not an auto-submit

The extension's click-to-fill (PR #21) fills the form in the candidate's own browser. The server-side rehearsal fills a copy of the public form in a browser JobPilot controls, so it can run in the background and produce a review report before the candidate opens the form. The candidate still submits on the employer site. Submitting from the server stays behind IA-5: a per-portal authorization review, a trusted confirmation signal and `SUBMISSION_UNKNOWN` handling (docs/automation-safety.md §7, §13).

Structural guarantee: the `BrowserSession` port has no click, key-press or submit operation, and a test fails if the Stagehand adapter gains one. Clicks live in three files of their own: `stagehand-options.ts` answers questions (dropdown and menu options, radio buttons, checkboxes, yes/no buttons), `stagehand-navigate.ts` follows Apply and Next, and `stagehand-submit.ts` presses Submit after approval (ADR-0003). The integration test serves a form and asserts it received zero POSTs.

## 3. Rules the planner enforces

- Only **confirmed** facts are used; an unconfirmed match becomes `NEEDS_USER_INPUT`.
- Sensitive questions (salary, visa, eligibility, demographics, health, criminal record…) use the same `SENSITIVE_QUESTION` rule as screening-answer drafting and are always the candidate's.
- Passwords are never filled.
- Radio buttons, yes/no buttons, menus and checkboxes are one field per question, with the site's own options. They are chosen only from the user's answers ("Your answers" on the application page, `application_answers`), and only when exactly one option fits.
- "Fits" includes options worded differently but meaning the same (`option-meanings.ts`; the extension has a copy,
  and `tests/option-meanings.test.ts` runs both on the same cases):

  | Kind | Same meaning | Never treated as the same |
  |---|---|---|
  | Job type | Full-time = Full time = FULL_TIME · Part-time · Contract = Contractor = Freelance = Fixed-term = Temporary · Internship = Intern = Trainee | Permanent and Full-time (a permanent job can be part-time) |
  | Where | Remote = Fully remote = Work from home = WFH = Distributed · Hybrid ("Hybrid (2 days in office)" is hybrid) · On-site = Onsite = In office = In person | "Partially remote" and Remote (it is hybrid) |
  | Reach | Worldwide = Global = Anywhere = International · Local = Local candidates only | |
  | Country | Nigeria = NG = Nigeria +234 = Federal Republic of Nigeria; USA = United States of America; UK = United Kingdom; Türkiye = Turkey | "no" and Norway (codes count in capitals only); "Congo" (two countries) |

  An option naming two job types ("Full-time or contract") or negating one ("Non-remote") is never taken. Dropdowns
  filled from profile details use the same rules (before, only the exact wording matched).
- A general default ("Sponsorship: No") never ticks a box and never answers a question that turns it around ("Can you work here without sponsorship?"). Those need the user's answer to that exact question.
- Uploads use the CV made for this job (or the profile's uploaded CV); the cover-letter field uses the letter the user approved, or the one made for this job. The job page shows that letter in full before Submit.
- Existing values are never overwritten. Hidden fields (honeypots) are not listed.
- A dropdown option is chosen only when exactly one fits your fact ("Lagos, Nigeria", not just "Lagos"); otherwise it is cleared and left for you.
- Every filled value is read back once the whole form is done, because some pages (Greenhouse) wipe early fields when they finish loading. A lost value is written once more; if it is still missing it becomes `NEEDS_USER_INPUT`.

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
- **Daily LLM budget in the database**, shared by every process and kept across restarts ([AI budget](../operations/ai-budget.md)). Per-job budgets remain enforced in the database too.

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

## 8. API, worker and UI

- Routes: `docs/api_contract.md` §7.6. Consent is recorded when the run is queued and re-checked when it starts; a run that waited past 30 minutes is `BLOCKED`, not executed.
- Storage: migration `013_prefill_rehearsals.sql`. The row is its own work item; QUEUED rows, and RUNNING rows with an expired 3-minute lease, are claimed by `pnpm worker` (the API only queues them outside tests; Docker Compose runs a `worker` service). Reclaiming a crashed run is safe because rehearsals never submit; after 2 attempts it becomes `FAILED`.
- Inputs are loaded at run time, exactly like the extension's `fill-data`: confirmed facts from the pinned profile, the newest approved cover letter for that profile version, and the profile's first CV document. That CV is copied under its original name into a private temporary folder, released only if its malware scan is `CLEAN` in production, and deleted after the run.
- One active run per job, 5 requests per hour per user, one Chrome at a time.
- The session page has a "Rehearse the application form" section: optional form link for job pages that embed the form, explicit consent checkbox, live status, field report and screenshot. The page CSP gained `img-src 'self'` for the screenshot.
- Production needs Chrome/Chromium on the host or image and `JOBPILOT_CHROME_PATH`.

## 9. Not done yet

1. Fixtures captured from real Greenhouse and Lever forms, and a manual check against live postings, before either adapter is enabled for users.
2. Handing the reviewed plan to the extension so it fills the candidate's own tab identically.
3. Chromium in the production Docker image.
4. Quality evaluation of AI drafts against the template baseline before enabling generation for users.
5. Port migration 013 when the deferred PostgreSQL migration happens (the SQL uses portable types).
