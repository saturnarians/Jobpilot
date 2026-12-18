# JobPilot Application Execution Modes

**Status:** Accepted product policy. The preference is saved per user and chosen on the Automation page (`/automation`).
**Decision:** See [ADR-0001](../adr/0001-hybrid-human-supervised-execution.md).

## Purpose

Give candidates a clear choice about how much assistance JobPilot may provide while ensuring backend policy, platform authorization and adapter capability determine what can actually happen.

## Modes

| Mode | Candidate experience | Permitted behavior |
|---|---|---|
| `MANUAL` | Candidate performs external steps | Discover, match, draft, review and provide employer handoff |
| `APPROVAL_REQUIRED` | Candidate reviews before consequential submission | A verified adapter may prepare/fill supported fields; submission waits for explicit per-application approval |
| `AUTONOMOUS` | Candidate pre-authorizes a bounded workflow | A verified, authorized adapter may execute within explicit scope, budgets, expiry and platform rules |

**Default product preference:** `APPROVAL_REQUIRED`.

On the Automation page the modes are called "I submit everything myself", "Ask me before submitting" and "Let me skip the
review". The last one cannot be chosen while submitting is off on the server (`JOBPILOT_AUTOPILOT_SUBMIT`). When it is
on, the person still ticks a box for each job, and it works only on the sites in `JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS`.

**Current runtime reality:** The existing `manual-web` adapter is `USER_GUIDED_ONLY`, `supportsSubmit: false`, and returns the employer application URL. The API does not currently fill or submit employer forms. This document does not change that behavior.

## Enforcement precedence

The effective permission is the intersection of:

1. Authenticated user and tenant ownership.
2. Active, scoped, unexpired consent.
3. User's selected execution mode.
4. Server-side execution policy.
5. Adapter support status and declared capability.
6. Verified integration authorization and platform terms.
7. Candidate-fact confidence and required human review.
8. Platform confirmation requirements and challenge state.
9. Rate, concurrency, daily and monthly budgets.

Any failed, missing, stale or unknown gate blocks the action or moves it to `NEEDS_REVIEW` / `BLOCKED`. User preference cannot override adapter authorization or platform rules.

## Consent

Consent must be explicit, scoped to action(s), target/platform where applicable, user and tenant, and have grant, expiry and optional revocation timestamps. Consent must not be inferred from account creation, a saved job, a general terms checkbox, or selecting autonomous mode alone. Submission consent should be distinct from permission to draft or autofill.

## Human review boundaries

Always pause for candidate review when:
- facts are missing, unverified or contradictory;
- a field asks for legal, work-authorization, demographic, salary, clearance or other sensitive declarations;
- field mapping confidence is below the adapter's tested threshold;
- the provider requires confirmation;
- CAPTCHA, MFA, login, rate-limit or access restriction appears;
- adapter health is degraded or the form differs from its verified contract.

Never bypass a challenge or ask an agent to fabricate an answer.

## Limits and controls

Autonomous runs require server-enforced per-run, per-user, per-tenant and per-adapter budgets; bounded concurrency; rate limits; execution deadlines; cancellation; pause; and revocation. Initial numeric limits must be set from measured provider constraints and abuse-risk review, not guessed in this document.

## Outcome semantics

- `SUBMITTED` means a trusted adapter-specific confirmation was observed.
- `SUBMISSION_UNKNOWN` means a submit attempt may have reached the provider but confirmation is unavailable. Do not retry automatically.
- `FAILED` means the adapter established that the operation failed without an ambiguous external side effect.
- Form fill and submit-button click are separate events and neither alone proves submission.

## UX requirements

Show the active mode, what JobPilot can do, the scope and expiry of consent, adapter support status, per-run limits, current run state, pause/cancel controls, and a human-readable reason when work is blocked or needs review. Do not imply that selecting a mode guarantees that every ATS supports it.

## Rollout

1. Keep current manual handoff behavior.
2. Add per-user settings and scoped consent persistence.
3. Add server-side policy evaluation and audit.
4. Add user-reviewed autofill only for verified adapters.
5. Enable autonomous actions adapter-by-adapter after authorization and end-to-end verification.
