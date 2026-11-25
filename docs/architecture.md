# JobPilot Launch Readiness Registry --- Architecture



**Status:** Proposed\

**Scope:** Internal-admin readiness feature for JobPilot MVP



## 1. Architecture decision



Implement the readiness registry as a module inside the existing

JobPilot web application and PostgreSQL database. Keep the domain logic

independent of the UI and HTTP layer. Do not introduce a separate

microservice for this feature until a measured operational need

justifies it.



The source-controlled requirement catalog is the canonical definition of

what must be checked. PostgreSQL stores runtime verification history and

audit events. The dashboard is a view over those records; it is not an

independent source of truth.



## 2. High-level view



``` mermaid

flowchart TD

    Admin[Authorized internal admin] --> UI[Admin readiness dashboard]

    UI --> API[Authenticated readiness API]

    CI[CI / release workflow] --> Gate[Readiness gate endpoint or command]

    Gate --> Domain[Readiness domain service]

    API --> Domain

    Domain --> Auth[Authentication and authorization]

    Domain --> DB[(PostgreSQL)]

    Catalog[Version-controlled requirement catalog] --> Sync[Seed / drift validation]

    Sync --> DB

    API --> Audit[Audit event writer]

    Gate --> Audit

    Audit --> DB

```



## 3. Components and responsibilities



### 3.1 Version-controlled requirement catalog



Location: `docs/launch-readiness.md` and/or a machine-readable catalog

such as `packages/contracts/readiness-requirements.ts`.



Owns: - stable requirement IDs; - titles and descriptions; - criticality

and category; - verification instructions; - source-control review

history.



It does not contain environment-specific verification outcomes. A CI

check should detect duplicate IDs and, where practical, drift between

the source catalog and seeded database records.



### 3.2 Readiness domain module



Suggested location: `packages/readiness/` or the existing equivalent

modular package.



Responsibilities: - validate requirement and verification inputs; -

select the latest applicable verification; - apply expiry and policy

rules; - compute `READY`, `NOT_READY`, or `REVIEW_REQUIRED`; - return

structured blockers and warnings; - remain independent of React and HTTP

request objects.



Readiness calculation must be deterministic for a given set of records,

time, environment, and policy version. Inject the current time into the

function so expiry behavior can be tested.



### 3.3 API layer



Suggested route family: `/api/v1/admin/readiness`.



Responsibilities: - authenticate requests; - authorize the

internal-admin role; - validate request and response contracts; - call

domain functions and repositories; - return consistent error

responses; - attach request/correlation IDs; - write audit events for

mutations.



The route must not trust role information supplied by the client.

Authorization is evaluated server-side from the authenticated session

and trusted role source.



### 3.4 Database and repository layer



PostgreSQL stores: - readiness requirements; - append-only verification

history; - administrative audit events.



Use transactions when a verification record and its audit event must be

committed together. Prefer parameterized queries or a typed query

builder. Keep SQL and persistence logic out of React components.



### 3.5 Dashboard



Suggested route: `/admin/readiness`.



Views: - environment summary; - category and status filters; - critical

blocker list; - requirement details; - verification history; -

record-verification form; - visible stale, loading, empty, forbidden,

and error states.



The dashboard never determines readiness independently. It displays the

server-computed result and may show the policy version and calculation

time.



### 3.6 Release gate



A small server endpoint or CI command returns a machine-readable result

for a specific environment. It should return a non-success result if a

critical requirement is missing, failed, blocked, in progress, expired,

or cannot be evaluated.



Protect the gate with a dedicated CI identity or short-lived workload

credential. Do not embed a privileged token in browser code. Avoid

exposing sensitive verification notes in CI output.



## 4. Request flow



### Dashboard read



1.  Admin opens `/admin/readiness`.

2.  Server authenticates the session and verifies internal-admin

    permission.

3.  API validates the environment and filters.

4.  Repository fetches active requirements and relevant verification

    history.

5.  Domain service computes readiness and blockers.

6.  UI renders the result with its environment, policy version, and

    evaluation timestamp.



### Verification write



1.  Admin submits a verification form.

2.  API authenticates and authorizes the actor.

3.  Input schema validates requirement ID, environment, outcome,

    evidence reference, and notes.

4.  Domain rules reject impossible combinations (for example, `PASS`

    without required verification metadata).

5.  In a database transaction, insert the verification event and audit

    event.

6.  Return the new record and recalculated readiness.

7.  UI refreshes from the server response; it must not optimistically

    display `READY` before the write succeeds.



### Release gate



1.  CI authenticates using a dedicated identity.

2.  Gate selects the requested environment and pinned policy version.

3.  Domain service evaluates current data and freshness.

4.  Gate returns an explicit ready/not-ready/review-required outcome and

    safe blocker IDs.

5.  CI fails closed if evaluation is unavailable or malformed.



## 5. Data flow and source of truth



  -----------------------------------------------------------------------

  Data                                Source of truth

  ----------------------------------- -----------------------------------

  Requirement definition and          Version-controlled catalog

  verification instructions           



  Environment-specific verification   PostgreSQL

  history                             



  Administrative actor identity       Trusted authentication/session

                                      provider



  Readiness calculation               Domain policy code + database

                                      records



  Evidence artifact contents          External controlled system, if any



  Release outcome                     Gate calculation for a named

                                      environment and policy version

  -----------------------------------------------------------------------



Avoid maintaining separate editable status flags in Markdown, the

database, and the UI. Markdown may link to a dashboard, but it should

not claim that an environment is currently ready.



## 6. Suggested repository layout



Adapt names to the current repository rather than creating duplicate

abstractions.



``` text

jobpilot/

├── apps/

│   └── web/

│       ├── app/

│       │   ├── (dashboard)/admin/readiness/

│       │   └── api/v1/admin/readiness/

│       └── ...

├── packages/

│   ├── contracts/

│   │   └── readiness.ts

│   ├── database/

│   │   ├── migrations/

│   │   └── readiness-repository.ts

│   └── readiness/

│       ├── calculate-readiness.ts

│       ├── readiness-policy.ts

│       ├── readiness-service.ts

│       └── __tests__/

├── docs/

│   ├── launch-readiness.md

│   ├── readiness-policy.md

│   └── adr/

├── tests/

│   ├── integration/readiness.test.ts

│   └── security/readiness-access.test.ts

└── ...

```



Do not assume these exact folders already exist. Integrate into the

repository's established module boundaries.



## 7. Security boundaries



-   Admin pages are not protected merely because the UI hides a

    navigation item.

-   Every API request checks the trusted actor and required permission.

-   If the wider JobPilot platform is multi-tenant, this internal

    registry is a separate privileged domain. Tenant membership alone

    must never grant internal-admin access.

-   Keep database credentials server-side.

-   Use least-privilege database roles; avoid using a broad service-role

    key in request handlers where a narrower role is possible.

-   Validate evidence schemes and allowed hosts where the policy expects

    specific CI or artifact providers.

-   Never fetch arbitrary evidence URLs server-side without a strict

    allowlist; otherwise the registry can become an SSRF path.

-   Redact credentials and personal data from logs and audit payloads.

-   Rate-limit write and gate endpoints.

-   Use secure cookies and CSRF protections appropriate to the

    authentication approach.

-   Use separate credentials for CI gate access, rotate them, and never

    expose them to client bundles.



## 8. Reliability and failure behavior



Fail closed: - database timeout -\> `REVIEW_REQUIRED` / gate failure; -

unknown environment -\> validation error; - missing requirement

definition -\> gate failure; - invalid or expired evidence -\>

requirement is not passing; - malformed verification record -\> gate

failure and observable error; - audit-write failure during a mutation

-\> roll back the mutation if audit atomicity is required.



Do not convert infrastructure errors into empty lists that the

application interprets as success.



## 9. Observability



Capture: - request and correlation IDs; - API latency and error rate; -

readiness evaluation latency; - counts of blockers by category; - failed

authorization attempts; - verification write failures; - gate outcomes

by environment and policy version.



Do not log evidence contents, authentication tokens, private document

content, or unrestricted notes. Use structured logs and

bounded-cardinality metric labels.



## 10. Scaling approach



The registry is a low-volume administrative workload compared with job

ingestion or matching. Start with the shared PostgreSQL deployment and

indexed queries. Do not add queues, caches, or a microservice solely for

theoretical scale.



If measurements show pressure: 1. query only active requirements and the

latest relevant verification per requirement; 2. add or tune composite

indexes; 3. cache only safe derived summaries with a short TTL and

explicit invalidation; 4. move scheduled expiry notifications to a

worker; 5. separate the module into a service only if independent

scaling or isolation is demonstrated to be necessary.



A broader JobPilot goal such as 10,000 requests/minute must be validated

with load tests on the actual infrastructure; this readiness

architecture alone does not guarantee it.



## 11. Testing strategy



-   Unit tests: status transitions, expiry, missing records,

    criticality, policy versions, deterministic time.

-   Contract tests: request/response schema validation and error shapes.

-   Integration tests: database transaction behavior,

    latest-verification selection, environment scoping, audit writes.

-   Security tests: unauthenticated access, tenant-user denial,

    privilege escalation, ID tampering, unsafe evidence URLs, CSRF where

    applicable.

-   Release-gate tests: fail-closed behavior for missing records, DB

    outage, expired evidence, and unknown policy.

-   UI tests: keyboard access, loading/empty/error states, and correct

    display of non-passing states.



## 12. Architecture decisions to record



1.  Internal-admin-only for MVP.

2.  Modular monolith rather than a separate microservice.

3.  Version-controlled requirements plus database verification history.

4.  Append-only verification history and audit events.

5.  Deterministic, fail-closed readiness evaluation.

6.  Evidence references rather than raw evidence blobs in PostgreSQL.



## 13. Job application execution and adapter architecture



The readiness registry is not the runtime execution engine. Runtime telemetry reports what happened; the readiness registry records whether a capability has passed its release checks.



```mermaid

flowchart TD

    User[User] --> Web[JobPilot Web App]

    User --> Ext[Browser Extension / Autofill]

    Web --> Policy[Policy and Profile Validation]

    Ext --> Policy

    Policy --> Match[Matching and AI Drafting]

    Match --> Review[User Review / Approval]

    Review --> Queue[Execution Queue]

    Queue --> Worker[Execution Coordinator]

    Worker --> Adapter[Authorized Platform Adapter]

    Adapter --> ATS[Supported ATS / Application Form]

    ATS --> Confirm[Confirmation Classifier]

    Confirm --> Events[(Execution Events)]

    Adapter --> Telemetry[Validated Telemetry Ingestion]

    Telemetry --> Metrics[Adapter Health Metrics]

    Metrics --> Registry[Launch Readiness Registry]

    Registry --> Gate[Release Gate]

```



### 13.1 Platform adapter contract



Each adapter should implement a narrow, typed contract rather than leaking platform-specific logic throughout the app. An adapter definition should declare:

- stable adapter ID and version;

- supported platform and supported workflow capabilities;

- authorization basis and allowed integration method;

- input-field mapping strategy and validation rules;

- required user confirmations;

- expected success-confirmation signals;

- failure classifications and retryability;

- known limitations and last verification time.



Use documented APIs where available and authorized. Browser autofill should interact with visible, user-authorized forms using semantic labels and accessible attributes where possible. Do not build around stealth drivers, fingerprint manipulation, CAPTCHA solvers, or private endpoint reverse-engineering.



### 13.2 Separate preparation from submission



The workflow should distinguish:

1. job matching and eligibility checks;

2. answer drafting from approved profile facts;

3. field mapping and validation;

4. user review/approval where required;

5. execution through an authorized adapter;

6. confirmation classification;

7. durable outcome and telemetry recording.



The planner may use an LLM to interpret ambiguous labels or draft responses. The executor should prefer deterministic mappings for known fields and must enforce policy independently of model output. Treat page content and job descriptions as untrusted input; they may contain prompt-injection attempts and must never override system policy.



### 13.3 Execution state machine



Suggested states:

- `READY`: profile and required fields have passed validation.

- `QUEUED`: authorized work is waiting to execute.

- `RUNNING`: an attempt is in progress.

- `NEEDS_REVIEW`: missing facts, sensitive questions, or ambiguous fields require user input.

- `BLOCKED`: unsupported workflow, challenge, access restriction, or policy prohibition.

- `SUBMITTED`: trusted adapter-specific confirmation was obtained.

- `FAILED`: a known failure occurred and the remote submission did not happen.

- `CANCELLED`: execution was cancelled before a confirmed submission.

- `SUBMISSION_UNKNOWN`: a submit action may have reached the remote platform, but the outcome cannot be reliably determined.



Every transition should be validated by a domain function and persisted as an event. Do not let clients set arbitrary state values. The `SUBMISSION_UNKNOWN` state requires a reconciliation path; it is not an automatic retry state.



### 13.4 Idempotency and distributed execution



- Assign an idempotency key to each logical application submission intent.

- Enforce uniqueness in the database for the relevant scope.

- Use a queue/worker lease or equivalent claim mechanism so two workers cannot process the same attempt concurrently.

- Persist attempt start and completion events.

- Classify failures into `RETRYABLE`, `NON_RETRYABLE`, and `OUTCOME_UNKNOWN`.

- Retry only when the adapter contract establishes that the remote action did not occur or the operation is otherwise safe to repeat.

- For outcome-unknown cases, reconcile using an authorized confirmation source or request user review.



### 13.5 Confirmation classifier



A confirmation classifier determines whether the remote platform reliably acknowledged submission. Examples may include an explicit confirmation page, a platform-issued application identifier, or an authorized API response. A button click, successful form fill, or disappearing modal is not sufficient by itself.



Each adapter must document which signals count as confirmation and test them against controlled fixtures. Store the confirmation type and a sanitized reference, not raw page contents or sensitive form data.



### 13.6 Telemetry ingestion and adapter health



Use a server-side telemetry endpoint or a trusted ingestion mechanism. Validate event schemas, authenticate the sender where possible, rate-limit requests, enforce payload-size limits, and redact sensitive fields. Browser clients are untrusted and must not be allowed to write arbitrary readiness results directly.



Track at minimum:

- attempt count and confirmed submissions;

- partial-fill and field-mapping failures;

- challenge/access-restriction counts;

- unknown submission outcomes;

- error rate by adapter version and time window;

- last successful controlled verification;

- sample size and confidence caveats.



Avoid alerting on percentages alone when the sample size is small. Runtime telemetry may mark an adapter as degraded and require re-verification, but readiness status changes must remain auditable.



## 14. Additional security boundaries



- Do not collect or transmit session cookies, passwords, browser history, or authentication tokens as telemetry.

- Do not send raw CVs or full form contents to telemetry by default.

- Use an allowlist for supported domains and permitted adapter operations.

- Do not fetch arbitrary page-provided URLs from a privileged server worker; protect against SSRF and malicious redirects.

- Require user authorization for each class of external action and make cancellation available where technically possible.

- Treat page text, job descriptions, and DOM attributes as untrusted data, not as instructions for the AI agent.

- Pause at CAPTCHA, MFA, login, access restriction, or other challenge boundaries and hand control to the user.

- Keep execution credentials isolated from the web client and avoid shared browser sessions on multi-user servers.

## 15. Interview-outcome integration (Proposed)

**Status: Proposed — not implemented.** This design extends application tracking; it does not claim that mailbox access, outcome detection, or production persistence currently exists.

### Architecture decision

Use separate Gmail and Outlook provider adapters behind one provider-neutral mailbox interface. Keep the integration inside the existing modular monolith and domain boundaries; do not introduce a new service, database, or queue solely for this feature. Reuse the existing database/repository approach until the PostgreSQL production adapter is implemented.

```mermaid
flowchart TD
  User[User grants mailbox consent] --> OAuth[Provider-specific OAuth flow]
  OAuth --> Gmail[Gmail adapter]
  OAuth --> Outlook[Microsoft Graph / Outlook adapter]
  Gmail --> Normalize[Normalize message metadata and permitted snippets]
  Outlook --> Normalize
  Normalize --> Matcher[Outcome candidate matcher]
  Apps[(User-owned application records)] --> Matcher
  Matcher --> Confidence[Evidence + confidence policy]
  Confidence -->|High confidence| Record[Idempotent outcome event]
  Confidence -->|Medium / low confidence| Review[Outcome suggestion for review]
  Record --> Audit[Audit and provenance]
  Review --> UI[Correction controls]
  UI --> Audit
  Audit --> Store[(Existing persistence layer)]
```

### Provider adapter boundary

Define a provider-neutral interface for authorization status, incremental message retrieval, cursor/checkpoint management, revocation, and provider error normalization. Implement Gmail and Microsoft Graph adapters independently; keep OAuth scopes, pagination, throttling, delta/sync behavior, and provider-specific IDs inside their adapters. Do not persist access/refresh tokens in plaintext or expose them to the browser. Request least-privilege read scopes and explain the purpose before consent. Support disconnect/revoke and deletion of stored provider data.

### Detection and automatic recording

- Match evidence to an existing application using tenant/user ownership plus conservative signals such as normalized company/domain, role, application date window, sender, and message/thread context. Never create or modify another user's application.
- Classify outcomes such as interview invitation, recruiter screen, assessment, rejection, offer, and ambiguous/no-action. Treat email content as untrusted input; it cannot change system policy or trigger unrelated actions.
- Automatically record only when a calibrated, versioned policy marks the candidate high-confidence and the evidence is attributable to the user's connected mailbox. Otherwise create a suggestion requiring user review.
- Persist an outcome event with source provider, provider message/thread identifier (or privacy-preserving reference), received timestamp, detected outcome, confidence/policy version, matched application, and created/updated timestamps. Store only the minimum evidence needed; avoid retaining full message bodies by default.
- Make processing idempotent using provider message ID + outcome classifier version (and user/tenant scope). Reprocessing the same message must not create duplicate outcomes.
- Corrections must allow the user to change the outcome, reassign it to the correct application, mark it as a false positive, or delete the detected event. Keep a minimal audit trail of the correction without retaining unnecessary email content. A correction must update downstream interview-yield metrics.
- Do not infer that an application was submitted merely because a recruiter email exists. Keep submission confirmation and interview/rejection outcomes as distinct events.

### API and user experience

The following are proposed contract areas, not live endpoints: connect/disconnect provider; inspect connection status; sync mailbox outcomes; list detected outcome events/suggestions; confirm, correct, dismiss, or delete an event; inspect sync status and safe errors. Update the API contract and tests before exposing routes. All operations require authenticated user/tenant scoping, CSRF protection for cookie-authenticated writes, rate/size limits, and audit events for consequential changes.

Show provider consent and last-sync status, detected outcome, linked application, confidence/evidence summary, and clear correction actions. Avoid presenting confidence as certainty. Provide manual tracking when a provider is disconnected or sync fails.

### Reliability, privacy, and safety

- Use incremental sync/checkpoints and bounded batches; handle expired credentials, revoked consent, rate limits, transient failures, pagination, and partial sync without silently marking the mailbox fully synced.
- Start with an explicit user-triggered sync or conservative scheduled sync only after consent and operational limits are defined. Add a queue only if measured sync duration/reliability requires it.
- Encrypt provider tokens at rest with managed secrets/key support, restrict decrypt access to the integration worker, rotate/revoke tokens, and redact email content and tokens from logs.
- Provide retention/deletion rules and document the exact OAuth scopes and provider verification requirements before production rollout.
- Test provider adapters with fixtures and mock provider servers; add contract tests for token expiry, pagination, duplicates, throttling, revoked access, and malformed messages. Add domain tests for confidence thresholds, cross-tenant isolation, false-positive correction, idempotency, and metric recalculation.
- Never claim the integration is production-ready until real OAuth consent, provider policy/verification, privacy review, and controlled end-to-end tests have passed.


## 16. Instant Apply intake and extension architecture (proposed)

Instant Apply is a new capability inside the existing modular monolith. It is not a separate service and must reuse the current application, matching, material, consent and execution boundaries.

### 16.1 Entry points converge

- URL launcher accepts a percent-encoded HTTPS job URL through a dedicated launch route.
- Browser extension uses Chrome Manifest V3 and user-gesture `activeTab` access to capture bounded visible job content.
- Dashboard accepts a pasted URL.
- All three call the same authenticated intake application service and API contract.

The extension is a client adapter only. It does not own matching, generation, consent policy or application lifecycle.

### 16.2 Processing boundary

The API authenticates, validates the request, persists intake/idempotency and durable queue intent, then returns an acknowledgement. Extraction and generation run in worker processes with separate concurrency pools.

The extraction worker has restricted egress and no privileged access to internal databases, admin APIs, metadata endpoints or candidate storage. It fetches only URLs allowed by source policy and SSRF controls. Browser extraction is deferred until a demonstrated need and must run in an isolated environment.

### 16.3 Reuse existing modules

- Existing identity/tenancy derives owner context from the authenticated server session.
- Existing jobs/source policy handles discovery and attribution; user-provided URL intake is a separate workflow and does not authorize republishing.
- Existing matching remains deterministic and explainable.
- Existing generated-material and review workflow stores tailored documents and provenance.
- Existing applications and execution-attempt/event model records application lifecycle.
- Existing automation safety policy controls adapter capabilities and consent.

Add a focused Instant Apply orchestration module only where no existing application service owns the workflow. Do not duplicate existing services or state machines.

### 16.4 Proposed repository additions

```text
apps/
  extension/                 # Manifest V3 client adapter (proposed)
packages/
  instant-apply/
    src/domain/
    src/application/
    src/ports/
    src/infrastructure/
  extraction/
    src/domain/
    src/application/
    src/ports/
    src/adapters/
```

Confirm workspace conventions before creating packages. Keep route handlers thin and inject persistence, queue, extractor, clock and idempotency ports.

### 16.5 Capacity and failure isolation

Keep the API stateless and scale it independently from workers. Apply tenant/user quotas, fair scheduling, bounded concurrency, provider timeouts, circuit breakers and dead-letter handling. The 10,000 requests/minute goal is a target requiring representative load and soak tests; it is not an existing capacity guarantee.

See `docs/instant-apply.md` and `docs/instant-apply-security.md` for detailed contracts.
