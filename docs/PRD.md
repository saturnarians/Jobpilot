# JobPilot Product Requirements Document

**Status:** Canonical platform PRD baseline
**Last updated:** 2026-11-27
**Initial market:** Nigeria and global remote opportunities

## 1. Vision and positioning

JobPilot helps people discover relevant employment opportunities, understand their fit, prepare truthful applications and manage progress from discovery through hiring outcomes.

**Positioning:** Your intelligent career agent — from opportunity discovery to getting hired.

JobPilot is not merely an auto-apply bot. Its long-term differentiation is candidate-centered career intelligence: verified candidate evidence, explainable matching, grounded application materials, controlled execution and learning from application outcomes.

## 2. Problem

Job seekers face fragmented job sources, stale or duplicate listings, unclear eligibility, repetitive forms, generic application materials and poor visibility into progress. Candidates often cannot explain why a role fits or which recurring skill gaps prevent qualification. Nigeria-based candidates targeting local and global remote work also need clear location, work-authorization, salary-currency, timezone and visa information.

## 3. Target users

- **Individual job seekers:** discover jobs, understand fit, prepare truthful applications and track outcomes.
- **Graduates and career changers:** identify recurring skill/evidence gaps and plan portfolio improvements.
- **Future organizational customers:** universities, career programs and coaches managing candidate cohorts. This requires explicit organization permissions and privacy controls and is outside the current MVP.

## 4. Product principles

1. Truth before conversion: never fabricate candidate qualifications or answers.
2. Explainability: show why a role matches and which evidence supports the assessment.
3. Candidate agency: consequential external actions require explicit, scoped and revocable authorization.
4. Permission-first data: activate sources only after terms and intended use are reviewed.
5. Privacy by default: minimize collection and scope data by tenant and user.
6. Reliable lifecycle: distinguish preparation, form completion, confirmed submission and unknown outcomes.
7. Accessible, low-friction UX: mobile usability, clear next actions and low-bandwidth resilience.
8. Incremental architecture: modular monolith, feature-oriented boundaries, DDD and Hexagonal Architecture.

## 5. Scope and current status

### Implemented baseline (verify source/tests before release)
- Account registration, email verification, login, session renewal and logout.
- Tenant/user-scoped profile facts and CV metadata/storage workflows.
- Job discovery APIs, normalized job records, filters and pagination.
- Saved-job tracking.
- Deterministic, explainable baseline job matching.
- Grounded cover-letter drafts with claim provenance, warnings and candidate review states.
- Application records, lifecycle transitions and internal idempotency.
- User-guided preparation returning the employer application URL.
- Source registry/collector controls and source-run health data.
- CLI application-confirmation preference and fail-closed submission gate.

### Execution preference and consent (implemented; HTTP routes lack integration tests)
- Persisted execution-mode preference per user and tenant.
- Persisted scoped, expiring and revocable execution-consent records.
- Authenticated APIs to read/update preferences and grant/list/revoke consent.
- Tenant/user ownership checks and per-user request rate limiting.

### Not implemented / future scope
- Candidate-facing settings UI.
- Execution policy that consumes persisted preference and consent to authorize adapter actions.
- Durable execution orchestrator, queue/worker, run/attempt/event ledger and outcome reconciliation.
- ATS form-fill or submission adapters and autonomous application submission.
- Semantic/vector matching, LLM resume rewriting, interview analytics and career coaching agents.
- Organization/coach administration and billing.
- PostgreSQL, distributed queues, shared object storage and multi-instance operation (deferred by ADR-0002 until measured need).

## 6. Core journeys

### Discover and evaluate
Candidate searches/browses jobs, filters by role/location/work mode, opens a listing with attribution/freshness, requests a match assessment and sees matching signals and missing evidence. Scores are advisory, not hiring probabilities.

### Prepare an application
Candidate saves a job or starts from a URL; JobPilot extracts and analyses the listing; candidate explicitly selects a named career profile; matching and evidence use only the selected profile snapshot; document generation requires a global opt-in and per-job consent; candidate reviews claims/warnings; JobPilot provides a guided employer handoff. Current manual-web behavior leaves form completion and submission to the candidate.

### Candidate profiles and shared facts
Candidate facts remain in one canonical, user/tenant-scoped library. A candidate can create multiple career profiles (for example, Frontend Developer, Business Analyst or Customer Success), each selecting facts and private CV documents from that library. Profiles may provide role-specific presentation overrides, but the canonical fact remains unchanged and an override must be explicitly confirmed before it can be used. Each profile update creates an immutable version. A preparation session must select one profile explicitly and pins its version and fact/CV metadata; no profile is silently selected or substituted. Historical sessions and materials retain the exact snapshot used.

### Manage execution preference and consent
Candidate reads the execution mode (first-use default APPROVAL_REQUIRED), chooses MANUAL, APPROVAL_REQUIRED or AUTONOMOUS, and separately grants consent for DRAFT, AUTOFILL or SUBMIT with optional target and expiry. Candidate can inspect and revoke consent. Preferences and consent records do not themselves enable an integration or authorize external side effects. Until policy enforcement and verified adapters exist, actual behavior remains user-guided.

### Future career intelligence
JobPilot identifies recurring role requirements, compares them with candidate evidence, recommends portfolio/learning improvements and can record interviews, rejections and offers. Outcome analysis must disclose limitations and avoid unsupported causal claims.

## 7. Functional requirements

| ID | Requirement | Priority | Status |
|---|---|---|---|
| FR-01 | Authenticate candidates and scope private data by tenant/user | P0 | Implemented baseline; release verification remains |
| FR-02 | Ingest jobs only from reviewed/authorized sources | P0 | Collector implemented; live source activation blocked |
| FR-03 | Normalize, deduplicate and expire stale listings | P0 | Implemented baseline |
| FR-04 | Search/filter jobs with bounded pagination and attribution | P0 | Implemented baseline |
| FR-05 | Save jobs and track application lifecycle | P0 | Implemented baseline |
| FR-06 | Match jobs against explicit candidate facts/preferences | P0 | Deterministic baseline |
| FR-07 | Draft truthful materials with provenance and review | P0 | Implemented baseline |
| FR-08 | Prepare application with consent and user handoff | P0 | Implemented; user-guided only |
| FR-09 | Persist execution mode per user and tenant | P1 | Implemented; service tests pass, no HTTP integration test |
| FR-10 | Grant/list/revoke scoped execution consents | P1 | Implemented; service tests pass, no HTTP integration test |
| FR-11 | Enforce preference/consent against adapter capabilities | P1 | Not implemented |
| FR-12 | Provide user-reviewed form autofill through verified adapters | P2 | Not implemented |
| FR-13 | Permit bounded autonomy only for authorized verified adapters | P2 | Not implemented |
| FR-14 | Track career skill gaps and application outcomes | P2 | Not implemented |
| FR-15 | Maintain multiple candidate profiles over one shared fact library | P1 | Merged (PR #13); automated CI passed |
| FR-16 | Pin a versioned profile snapshot to each URL-driven preparation session | P1 | Merged (PR #13); automated CI passed |
| FR-17 | Enforce disabled-by-default generation and per-job material consent/budgets | P1 | Merged (PR #13); automated CI passed |
| FR-18 | Provide analysis-first, instant-preparation and Chrome side-panel entry experiences | P1 | Merged (PR #13); Chromium E2E passed, manual side-panel smoke pending |

## 8. Hybrid execution policy

JobPilot adopts Model C: Hybrid, human-supervised autonomy, as recorded in ADR-0001.

- MANUAL: prepare and guide; candidate performs external actions.
- APPROVAL_REQUIRED: a verified adapter may populate supported fields, but candidate reviews and approves submission.
- AUTONOMOUS: bounded actions only under explicit scoped consent, verified/authorized adapter, platform rules, verified candidate facts and server-enforced limits.

The product default is APPROVAL_REQUIRED. Preference is not permission. Consent is separate by action scope. Adapter authorization and platform confirmation requirements override user preference. CAPTCHA, MFA, access restrictions and uncertain submission outcomes always pause execution. Current manual-web remains user-guided and cannot submit.

## 9. Non-functional requirements

### Security and privacy
- Authenticate every private API operation.
- Derive tenant/user identity from validated session; never trust client-supplied ownership IDs.
- Enforce tenant/user scope in queries and database constraints.
- Hash credentials/tokens at rest; never log secrets, full CVs or full application answers.
- Store consent scope, policy version, grant time, expiry and revocation.
- Provide export/deletion and retention controls before production launch.
- Apply CSRF protection to cookie-authenticated state-changing routes.

### Reliability and performance
- Bound request bodies, pagination, rate limits, worker concurrency and external calls.
- Use idempotency for internal operations; do not assume external ATS actions are idempotent.
- Represent unknown external outcomes distinctly; never blindly retry them.
- Persist background work so the single API instance recovers it after restart (ADR-0002). PostgreSQL and durable distributed queues are required only before any future multi-instance deployment.
- Treat 10,000 API requests/minute as a capacity objective, not a current claim. Validate with representative load/soak/failure tests and publish p50/p95/p99 latency, errors, queue lag and resource saturation.

### Accessibility and observability
- Mobile-first, keyboard-accessible workflows with clear status, attribution, match explanations, consent scope and cancellation.
- Structured redacted logs and correlation IDs.
- Measure job freshness, source failures, draft review, application transitions, consent grants/revocations and API latency.
- Do not expose private candidate content through telemetry.

## 10. Success metrics

Measure outcomes rather than raw automation volume: relevant jobs viewed/saved per active candidate; listing freshness and source-policy compliance; usefulness of match explanations; draft approval/edit/rejection rates; candidate-reported time saved; interview invitations/offers per tracked cohort with sample-size and attribution caveats; consent comprehension/revocation success; blocked unauthorized-action attempts; availability, latency, errors, queue lag and tenant-isolation incidents.

Do not market higher interview conversion or hiring probability without transparent, adequately sized evaluation.

## 11. Monetization and distribution

Potential progression: free discovery/matching/tracking; individual premium for deeper matching, application materials and career intelligence; future career-program dashboards with explicit data access controls. Do not promise unlimited automated applications before adapter cost, provider limits, operational burden and authorization are established. Distribution should emphasize practical job-search value, transparency and measurable candidate outcomes.

## 12. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Unauthorized source use | Review terms, intended use, attribution, retention and quotas |
| Fabricated AI claims | Ground drafts in candidate facts; provenance and review |
| Duplicate/uncertain submissions | Idempotency, trusted confirmation, unknown state, no blind retry |
| ATS changes/account restrictions | Adapter verification, degradation controls and human handoff |
| Cross-tenant exposure | Server-derived scope, DB constraints and negative tests |
| Overstated match quality | Explainable baseline and evaluation sets |
| Cost spikes | Budgets, quotas, caching and bounded workers |
| Premature scale claims | Load tests and production infrastructure gates |

## 13. Release gates

JobPilot is not approved for public production until clean reproducible pnpm install/lockfile, supported SQLite driver verification, live email delivery, real ClamAV, an authorized live job source, a verified single-instance SQLite runtime on durable private storage (ADR-0002), persisted background-job recovery, coordinated database/CV backup and restore, security/accessibility review and representative load/failure testing are complete.

New execution-preference and consent endpoints require automated tests and security review before release. Their existence does not mean application execution is automated.

## 14. Source-of-truth references

- Engineering index: index.md
- Platform architecture: architecture/system-architecture.md
- Hybrid execution ADR: adr/0001-hybrid-human-supervised-execution.md
- Single-instance SQLite ADR: adr/0002-single-instance-sqlite.md
- Execution modes: product/execution-modes.md
- Execution domain schema: product/execution-schema.md
- API contract: api_contract.md
- Automation safety: automation-safety.md
- Implementation phases: ../PHASES.md
- Project memory: ../memory.md
