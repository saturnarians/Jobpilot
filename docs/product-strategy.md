# JobPilot Product Strategy

**Decision status:** Adopted product direction
**Last reviewed:** 2026-10-25
**Canonical owner:** Product strategy; implementation status remains in `memory.md` and `PHASES.md`

## 1. Strategic choices

- **Automation model:** Trusted automation for pre-authorized, supported portals, guarded by explicit consent, verified user facts, provider authorization, adapter health, and auditable submission confirmation.
- **Initial market:** Nigeria-first, with global remote roles included when the candidate's location, work authorization, and eligibility match.
- **Primary success metric:** Interviews earned per 100 applications.
- **Product promise:** Help candidates spend their application effort on better-fit roles and turn that effort into more interview opportunities, without fabricating claims or putting their accounts at unnecessary risk.

These are product decisions, not claims that every capability is already implemented. The current platform is not production-approved; see `memory.md` and `PHASES.md`.

## 2. North-star metric

**Interviews earned per 100 applications** = (unique interview opportunities attributable to submitted applications ÷ eligible submitted applications) × 100.

Count an interview opportunity only when the candidate records or connects evidence of an employer/recruiter invitation to an interview, screening call, or equivalent hiring conversation. Do not count application views, automated acknowledgements, recruiter marketing, or unverified guesses.

Report the metric with:
- cohort and time window;
- number of applications in the denominator;
- number of interview opportunities in the numerator;
- source/ATS coverage and missing-outcome rate;
- role family, seniority, location eligibility, and remote/on-site segment where sample size protects privacy.

Use a rolling 30/60/90-day cohort view. Because interviews can occur weeks after submission, do not compare immature cohorts as if all applications had equal follow-up time. Display the raw counts and confidence/context; do not optimize against a small sample as if it were conclusive.

### Supporting guardrail metrics

1. **Application fit:** proportion of applications meeting the user's required criteria.
2. **Submission integrity:** confirmed submissions / attempted submissions; track `SUBMISSION_UNKNOWN` separately.
3. **User safety:** duplicate submissions, unauthorized actions, incorrect claims, account restriction signals, and privacy incidents. Target zero for severe events.
4. **Outcome capture:** applications with a known outcome or a timely follow-up prompt.
5. **Efficiency:** useful applications and interview opportunities per unit of user time and operating cost.
6. **Candidate experience:** time to first relevant shortlist, time saved, opt-out/cancellation completion, and user-reported relevance.

Do not maximize application volume if doing so reduces interview yield, truthfulness, account safety, or user trust.

## 3. Target users and market sequence

### Initial wedge: candidates in Nigeria

Prioritize Nigerian candidates seeking entry-level, graduate, junior, career-transition, and experienced roles across Nigerian employers and remote-first companies. Build filters and explanations around:
- Nigeria-based eligibility and location;
- remote roles that explicitly accept applicants in Nigeria;
- work authorization and country restrictions;
- time-zone and compensation details when published;
- employer, role, application deadline, and source freshness.

### Expansion: global remote roles

Include global remote jobs only when eligibility is explicit or can be established. Never label a role "available globally" solely because it says "remote". Preserve unknown eligibility as unknown and ask the user when a decisive fact is missing.

## 4. Product workflow

1. **Discover:** ingest from authorized APIs, feeds, employer ATS pages, and reviewed sources. Preserve source attribution, freshness, and eligibility evidence.
2. **Qualify:** apply hard constraints first (location/work authorization, role type, salary floor if set, seniority, required skills), then rank by explainable fit.
3. **Personalize:** create a CV/cover letter/application-answer draft from verified profile facts. Every material claim must have provenance; unknown facts require user input.
4. **Authorize:** the user grants a scoped permission for supported portals and actions. Permission names the portal, action class, profile/material version, and duration or revocation boundary.
5. **Execute:** a policy gate checks user consent, adapter status, provider authorization, required-field confidence, profile verification, rate limits, challenge state, and platform confirmation rules before each consequential action.
6. **Confirm:** distinguish prepared, autofilled, submitted, acknowledged, interview, rejected, withdrawn, failed, and unknown outcomes. Submission requires reliable confirmation evidence.
7. **Learn:** ask for or ingest outcome updates, attribute interviews to application cohorts, and improve ranking based on outcomes without silently changing user facts or relaxing safety gates.

## 5. Trusted automation boundary

"Pre-authorized" is necessary but not sufficient. A user preference for automation never overrides provider rules or adapter support status.

Automatic submission may run only when all conditions pass:
- the user has explicitly opted in and granted scoped, revocable authorization for the supported portal/action;
- the portal integration's permitted-use basis has been reviewed and recorded;
- the adapter is `SUPPORTED`, current, and tested for the exact capability;
- the user profile facts and application materials used are verified and versioned;
- required fields are mapped deterministically; ambiguous or sensitive declarations are excluded or sent for review;
- no CAPTCHA, MFA, suspicious-activity warning, rate limit, access restriction, or unsupported interaction is present;
- provider-required confirmation is respected;
- a per-user and per-portal rate/concurrency budget is available;
- an audit event is written and the result can be reconciled.

If any condition fails, stop and move to `NEEDS_REVIEW`, `BLOCKED`, or `USER_GUIDED_ONLY`. Never bypass controls, rotate identities to evade limits, spoof fingerprints, solve CAPTCHAs automatically, reverse-engineer private submission endpoints, fabricate facts, or blindly retry a submission whose outcome is unknown.

## 6. Architecture implications

Keep the existing modular monolith/API as the product boundary for the MVP; do not split into microservices without measured need. Implement these responsibilities as explicit modules/contracts, reusing existing equivalents where they exist:

- **Source registry and ingestion:** per-source permission, terms review, attribution, quotas, retention, freshness, and health.
- **Candidate profile and fact provenance:** verified/unverified facts, evidence/source, user confirmation, and immutable versions used for an application.
- **Eligibility and matching:** hard eligibility filters separate from explainable ranking; no inference that turns unknown facts into true.
- **Application materials:** generated claims link to approved profile facts; draft versions and review state are persisted.
- **Authorization policy:** scoped grants, expiry/revocation, portal/action scope, and server-side policy evaluation.
- **Adapter registry:** capabilities, permission basis, version, last verification, support state, rate limits, challenge behavior, and confirmation signals.
- **Execution orchestrator:** durable state transitions, idempotent internal requests, cancellation, bounded retries, unknown-outcome reconciliation, and no duplicate blind submission.
- **Audit and outcome analytics:** minimal sensitive-data telemetry, immutable consequential-action records, outcome timestamps, cohort attribution, and privacy-safe aggregation.

Use the existing TypeScript API and Python collector boundary where it fits. Add a queue/worker only when durable execution scheduling, concurrency control, or workload measurements justify it. Keep persistence behind repositories/contracts so SQLite local development can be replaced by the planned managed PostgreSQL deployment without putting SQL into domain logic.

## 7. Roadmap priorities and release gates

### P0 — Evidence-backed foundation
- Keep identity, tenant isolation, verified facts, private CV handling, application lifecycle, idempotency, source provenance, and audit trails reliable.
- Reproduce clean dependency installation and CI; verify the supported production database driver.
- Maintain synthetic fixtures and mock providers for local development.
- Define event schemas for application states and interview outcomes.

**Exit:** repeatable CI and smoke tests; no claimed production readiness without evidence.

### P1 — One permitted discovery source and outcome-quality baseline
- Review one real source's permission basis, terms, attribution, quota, and retention.
- Verify ingestion freshness, eligibility fields, deduplication, and source health.
- Instrument matching decisions and capture baseline interview-yield data.

**Exit:** a source is enabled only after review and fixture/contract tests; matching explanations are reproducible.

### P2 — Supported portal, review-first execution
- Choose one portal with an explicit, documented permitted-use basis.
- Implement an adapter contract and capability registry; begin with field mapping and user-guided completion.
- Add authorization grants, pause/cancel, verified-fact gates, sensitive-field review, and submission-state reconciliation.
- Test challenge handling, timeouts after submit, duplicate prevention, and audit privacy.

**Exit:** security review and adapter evidence pass. Do not enable auto-submit yet.

### P3 — Limited trusted auto-submit pilot
- Enable automatic submission only for a specific adapter/capability that has passed all gates in this strategy and the safety policy.
- Use a small opt-in cohort, strict per-user budgets, kill switch, alerting, and rapid disable/downgrade.
- Review false claims, unknown outcomes, duplicate submissions, account warnings, and interview yield weekly.

**Exit:** no unresolved critical safety issues; outcomes are sufficiently captured to evaluate yield; rollback and incident procedures are tested.

### P4 — Improve interview yield before adding breadth
- Analyze yield by role family, seniority, eligibility, source, CV/material version, and matching band.
- Run controlled experiments on ranking and personalization without fabricating claims or silently changing consent.
- Add another source/portal only when evidence shows it improves coverage or yield enough to justify maintenance and risk.

### P5 — Scale production responsibly
- Complete managed PostgreSQL, private object storage, real email delivery, malware scanning, secrets management, backups/restore, observability, load/security testing, privacy/retention, and deployment gates.
- Scale queueing and adapter concurrency from measured limits, not guessed throughput.

## 8. Marketing and positioning

**Positioning:** JobPilot is the trusted job-search autopilot for candidates in Nigeria who want relevant local and genuinely eligible global remote roles, personalized truthfully and tracked through real outcomes.

**Core message:** "Fewer wasted applications. More chances at interviews—with automation you control."

Support the claim with:
- explainable fit and eligibility before application;
- materials grounded in the candidate's verified experience;
- supported, pre-authorized execution with visible audit trails;
- clear confirmation and follow-up tracking;
- transparent cohort-level interview-yield reporting.

Do not advertise guaranteed interviews, universal portal support, undetectable automation, unlimited applications, or capabilities not enabled and verified. Before sufficient outcome data exists, market the workflow and safety design—not a numerical performance uplift.

## 9. Competitive strategy\n\nThe competitor evaluation and its evidence caveats are recorded in [`competitor-evaluation.md`](competitor-evaluation.md). JobPilot should combine continuous discovery, role-specific materials, deterministic field mapping, optional review, and durable outcome tracking—but differentiate through evidence-backed reliability rather than raw submission volume. Each adapter must be versioned and capability-scoped; unexpected forms or ambiguous fields fail closed; possible post-submit timeouts enter `SUBMISSION_UNKNOWN` and are reconciled rather than blindly retried. These controls directly address the failure patterns described in the supplied competitor comparison without treating those vendor claims as independently verified facts.\n\n## 10. Decision rules

When choices conflict, prioritize in this order:
1. Legal/provider authorization and user consent.
2. Factual accuracy, candidate account safety, and privacy.
3. Eligibility and relevance.
4. Confirmed application integrity and outcome observability.
5. Interview yield.
6. Application volume and operating cost.

Any proposed change to these strategic choices must update this file and the implementation plan in the same change.
