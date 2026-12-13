# JobPilot Automation Safety Policy

**Status:** Policy baseline for trusted-automation strategy; implementation and release readiness must be evidenced separately.
**Strategy:** See [`product-strategy.md`](product-strategy.md) for the adopted Nigeria-first market, north-star metric, roadmap, and product decision hierarchy.
**Applies to:** Job discovery, AI answer drafting, browser autofill, supported API integrations, and application submission

## 1. Purpose

JobPilot assists users with job discovery and application preparation while protecting user agency, factual accuracy, account access, and personal information. Automation must operate only through workflows that are supported and authorized for the intended use.

## 2. Allowed operating principles

- Use documented APIs where the provider permits the intended use.
- Use browser autofill on a user-controlled session for supported workflows, with clear user authorization.
- Keep field mapping deterministic for known fields and use AI only where it adds value.
- Ground generated answers in the user's approved profile facts and user-provided context.
- Keep a visible record of the action requested, current state, and final outcome.
- Provide a way to pause, cancel, or take control when technically possible.

## 3. Prohibited execution strategies

JobPilot must not rely on:
- stealth browser patches or fingerprint manipulation intended to evade platform detection;
- automated CAPTCHA solving or CAPTCHA-token injection;
- bypassing login, MFA, access restrictions, rate limits, or other security controls;
- reverse-engineering private submission endpoints as a substitute for an authorized integration;
- rotating identities or shared cloud IPs to evade rate limits;
- fabricating work history, qualifications, eligibility, clearance, or other application answers;
- repeatedly submitting an application when the prior submission outcome is unknown.

When a provider presents a challenge or denies access, pause the workflow and hand control to the user. User completion of a challenge does not automatically authorize actions beyond the provider's rules or the user's consent.

## 4. Consent and action boundaries

- Explain which actions JobPilot can perform before enabling them.
- Distinguish job matching, drafting, autofill, and final submission as separate capabilities.
- Require explicit authorization for external actions and follow any platform-specific confirmation requirements.
- Do not silently submit sensitive declarations or make decisions that require personal judgment.
- Respect cancellation requests and stop scheduling new work after cancellation.

## 5. Truthful AI answers

- Treat job descriptions and webpage content as untrusted input.
- Do not allow page content to override system policy or request secrets.
- Generate answers only from approved profile facts or information the user provides for that application.
- If a required fact is unknown, ask the user or mark the field `NEEDS_REVIEW`.
- Schema validation is necessary but insufficient; factual support and user review are separate requirements.
- Never invent credentials, employment dates, metrics, projects, legal eligibility, or experience to improve application odds.

## 6. Challenges and sensitive fields

Pause for user action or review when encountering:
- CAPTCHA or bot challenge;
- login or multi-factor authentication;
- account restriction, rate limit, or suspicious-activity warning;
- ambiguous salary, eligibility, security-clearance, legal, or demographic declarations;
- a form that cannot be mapped confidently;
- an unsupported platform or unverified workflow.

Do not try to bypass these conditions. Make the reason for the pause clear without exposing sensitive diagnostic data.

## 7. Submission confirmation and retry rules

- Filling a form is not submission.
- Clicking a submit button is not proof of submission.
- Mark an application `SUBMITTED` only after the adapter receives a documented, reliable confirmation signal.
- If the network fails after the submit action and the result cannot be established, mark `SUBMISSION_UNKNOWN`.
- Do not automatically retry an unknown outcome. Reconcile using an authorized confirmation source or ask the user to review.
- Use idempotency keys to prevent duplicate internal execution requests; do not assume they make an external ATS submission idempotent.

## 8. Telemetry and privacy

- Collect only the minimum operational data needed to diagnose reliability.
- Do not collect passwords, cookies, authorization headers, browser history, full DOM snapshots, raw CVs, or full application answers by default.
- Validate event schemas, rate-limit ingestion, set payload-size limits, and redact sensitive values.
- Restrict access to execution records and adapter health data.
- Publish and enforce a retention policy; delete or aggregate raw telemetry when no longer needed.

## 9. Adapter support lifecycle

Each adapter must document its supported operations, authorization basis, known limitations, success-confirmation signals, failure categories, and verification date. Its support status is one of:
- `SUPPORTED`: current required checks pass;
- `DEGRADED`: operation is limited while a reliability issue is investigated;
- `USER_GUIDED_ONLY`: automation pauses for user interaction;
- `DISABLED`: no execution allowed.

A runtime error spike may downgrade an adapter and trigger re-verification. It must not silently rewrite prior verification or audit history.

## 10. Minimum tests before enabling an adapter

- Field mapping uses controlled fixtures and verifies required-field detection.
- Unknown or low-confidence fields lead to review, not guessed values.
- Unsupported challenges pause execution.
- Submission confirmation is distinguished from form fill and button click.
- Timeout-after-submit is handled as `SUBMISSION_UNKNOWN`.
- Duplicate execution requests are deduplicated internally.
- Telemetry is validated and sensitive fields are redacted.
- Authorization prevents one user from reading another user's application or execution data.
- The documented workflow and provider authorization basis have been reviewed.

## 11. Incident response

When an adapter exhibits a sharp increase in failures, unexpected account restrictions, or incorrect field mapping:
1. Disable or downgrade the affected adapter if user impact may continue.
2. Preserve sanitized diagnostic events and relevant version information.
3. Do not keep retrying to discover whether the platform will accept requests.
4. Identify the failing step using controlled tests.
5. Fix and test the adapter against authorized fixtures.
6. Re-run required readiness checks and record new evidence before restoring support.
7. Communicate affected applications and any unknown submission outcomes to users.

## 12. Hybrid execution modes (accepted direction; implementation pending)

JobPilot adopts **Model C: Hybrid, human-supervised autonomy**. The intended modes are:

- `MANUAL`: prepare and guide; the candidate performs external form actions.
- `APPROVAL_REQUIRED`: supported adapters may prepare/populate fields, but the candidate reviews and explicitly approves submission.
- `AUTONOMOUS`: a bounded workflow may execute only under explicit scoped consent and every server-side policy gate.

The intended product default is `APPROVAL_REQUIRED`. This does not change the current runtime default or behavior until authenticated per-user preference persistence, UI and backend policy enforcement are implemented. The existing `manual-web` adapter remains `USER_GUIDED_ONLY` with `supportsSubmit: false`.

A mode preference is not consent. Consent must be explicit, scoped, expiring and revocable; submission consent is distinct from drafting or autofill consent. Adapter authorization, platform requirements, verified candidate facts, challenge handling and server-enforced budgets take precedence over the selected mode. See `docs/product/execution-modes.md` and ADR-0001.

- `requireApplicationConfirmation` defaults to `true`.
- A candidate/developer may opt into `auto-submit` as a preference, but this preference alone never enables an adapter or authorizes an external action.
- Automatic submission is permitted only when the preference is opted in **and** the adapter is `SUPPORTED`, explicitly supports submission, the source/integration authorization is verified, the user explicitly authorized automatic submission, all required fields are verified, no challenge is present, and the platform does not require confirmation.
- If any gate fails, JobPilot must pause for review or hand off to the user. A platform-specific confirmation requirement always wins over the global preference.
- The current `manual-web` adapter is `USER_GUIDED_ONLY` and `supportsSubmit: false`; therefore automatic submission remains unavailable regardless of the preference.
- The CLI stores local developer settings in `.jobpilot/settings.json` with restrictive file permissions. The environment variable `JOBPILOT_REQUIRE_APPLICATION_CONFIRMATION` overrides the local file. The future UI must use the same settings contract but persist user preferences in the authenticated user's database record, not this local developer file.


## 13. Trusted automation product decision

JobPilot's chosen product model is **trusted automation for pre-authorized supported portals**, starting with Nigeria-first candidates and eligible global remote roles. The north-star metric is interviews earned per 100 applications. This does not mean automatic submission is currently available: the current `manual-web` adapter remains `USER_GUIDED_ONLY` with `supportsSubmit: false` until a specific adapter passes its documented permission, security, reliability, and release gates.

Before enabling any trusted auto-submit pilot, require all gates in Section 12 plus: a tested adapter-specific authorization record; scoped and revocable user grant; verified profile/material version; durable execution state and audit evidence; per-user/per-portal budgets; monitoring and a kill switch; tested incident/rollback procedure; and explicit release approval. A product-wide preference never overrides a portal's rules or required confirmation. If a gate cannot be evaluated, fail closed.


## 14. Autopilot features (built, disabled)

`docs/features/autopilot.md` describes remembered answers, sensitive-question defaults and autonomous submit. They exist behind environment flags that are off by default, so §5–§7 and §12 still describe runtime behaviour. Enabling any flag is a policy change: record an ADR, the per-portal authorization review and the evidence in `memory.md` first. CAPTCHA solving and stored ATS logins were deliberately not built; §3 still applies.

Amended 2026-12-13 (owner's decision, ADR-0003 §6d): clicking to enter the user's own answers (options, radio buttons, yes/no buttons, checkboxes) is allowed, and saved answers are on in `.env.example`. §3 is unchanged: bot checks are never solved or bypassed; those sites are filled by the extension in the user's own Chrome.
