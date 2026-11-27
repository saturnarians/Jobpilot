# JobPilot URL-Prefix Job Preparation — M0 Capability Audit

**Status:** M0 complete — repository capability audit  
**Audit date:** 2026-11-27  
**Repository:** saturnarians/Jobpilot  
**Audited branch and commit:** main — ee0ecd8ff5a045b8ced04d035f65072b6fc829a9  
**Latest CI evidence inspected:** workflow run #458, run ID 45916767909 — success on Node 24, Node 26, and Chromium browser E2E  
**Purpose:** establish the actual implementation baseline before designing the URL-prefix job preparation extension.

> This is a source-code and contract audit, not a claim that the product is production-ready. The findings are bounded to the audited commit. Recheck main before implementation if it has advanced.

## 1. Executive conclusion

JobPilot already has most of the underlying job-intake and user-guided application-preparation capabilities. The URL-prefix feature should extend the existing Instant Apply workflow rather than create a second preparation backend.

The main missing product capability is **candidate profile selection**. The current platform stores user profile facts and uploaded CV documents, but it does not model named, independently selectable candidate profiles or bind facts and CVs to a profile version. The current matching and drafting routes load the user's full set of profile facts.

The second major gap is **opt-in automatic generation enforcement**. JobPilot persists execution preferences and DRAFT/AUTOFILL/SUBMIT consent records, but the stored preference is not consumed by a generation policy or orchestrator. Existing Instant Apply draft routes are manually invoked. The AUTONOMOUS execution preference must not be treated as automatic document-generation permission.

The third gap is **the requested extension overlay**. The existing Manifest V3 extension is a popup-based capture client. It is not a side panel or injected overlay.

The right implementation is therefore an incremental extension of:
- the existing Instant Apply intake/session lifecycle;
- existing extraction and URL security;
- profile facts and CV storage;
- matching and requirement evidence;
- generated materials and review;
- application records and the guided employer handoff;
- the existing Chrome extension client.

Do not create a parallel job, application, material, consent or execution lifecycle.

## 2. Repository and architecture map

### Runtime layout observed

| Location | Existing responsibility |
|---|---|
| apps/api | Node HTTP API, authentication boundary, server-rendered launcher/session pages and route composition |
| apps/extension | Manifest V3 popup, Chrome Identity/PKCE flow, visible-page capture and snapshot submission |
| packages/identity | User identity, session and extension authorization |
| packages/persistence | SQLite store and ordered SQL migrations |
| packages/extraction | Public HTTPS job-page fetching, URL validation and job normalization |
| packages/instant-apply | Intake sessions, snapshot processing, retries, cancellation and SQLite outbox |
| packages/matching | Explainable matching, requirement evidence, cover-letter/CV/screening drafts |
| packages/applications | Existing application lifecycle and idempotent application creation |
| packages/storage | CV document validation and private local filesystem storage |
| packages/execution | Execution preference and scoped consent persistence |
| packages/automation | Adapter registry and application settings |
| packages/contracts | Shared application/outcome contracts |
| packages/outcomes | Application outcome tracking |

There is no separate apps/web frontend in the audited tree. The launcher and session experience are HTML rendered by the API; the extension UI is its popup.

### Architecture assessment

**Current style:** package-oriented modular monolith, with feature/domain packages and an intended DDD/ports-and-adapters direction.

**Important qualification:** the implementation is not fully hexagonal yet. For example, InstantApplyService and ApplicationService depend on the concrete SqliteStore, the extraction service is called directly, and HTTP route composition remains concentrated in apps/api/src/server.ts. Treat ports/adapters as a direction for new boundaries, not as a description of every existing dependency.

Do not introduce microservices or a new package hierarchy merely to make the proposed feature look more modular. Extend the existing package boundaries and introduce an abstraction only where it isolates a real external dependency or enables a needed test.

## 3. Capability inventory

| Capability | Current implementation | M0 finding | Preparation-feature decision |
|---|---|---|---|
| URL launcher | GET /launch accepts a job URL query parameter; authenticated intake creates a session | Implemented | Reuse. Do not assume /prepare is already a route |
| Intake lifecycle | POST /api/v1/instant-apply/intakes; session read, retry and cancel routes | Implemented | Reuse the session as the preparation workflow anchor |
| URL safety | HTTPS-only public URL validation, DNS checks, pinned IPv4 connection, redirect revalidation and response/time bounds | Implemented with limits | Reuse; preserve all guards |
| Job extraction | JSON-LD JobPosting first, HTML metadata fallback; normalized job fields and content hash | Implemented baseline | Reuse and extend only for evidenced extraction gaps |
| Extension snapshot intake | Bounded, user-reviewed snapshot is validated server-side and processed through the same intake | Implemented | Reuse |
| Candidate profile facts | GET/POST profile facts; user confirmation; records scoped by user and tenant | Implemented, but not profile-grouped | Extend to named candidate profiles |
| CV documents | Upload/list/delete; PDF/DOCX validation, size limit, private local storage and production scanner fail-closed behavior | Implemented baseline | Reuse document records; profile association and text extraction are missing |
| Candidate profile selection | No candidate_profiles aggregate or profile ID/version in the preparation session | Not implemented | Required new capability |
| Matching | Deterministic scoreJob baseline using explicit facts and user-entered keywords/preferences | Implemented baseline | Reuse; do not claim an AI ranking engine |
| Requirement evidence | Requirement checklist with VERIFIED_MATCH, NOT_EVIDENCED and CONFIRMED_GAP; user links own facts and confirms them | Implemented | Reuse; ensure evidence is scoped to the selected profile |
| Cover-letter drafting | Deterministic draft from explicit profile facts, with claims/provenance and warnings | Implemented | Reuse and bind to selected profile snapshot |
| Tailored CV draft | Deterministic content from facts linked to job requirements | Implemented | Reuse; actual uploaded CV parsing/rewriting is not present |
| Screening answers | User-pasted questions; evidence-based answers; sensitive questions require user input | Implemented | Reuse; distinct from general interview-question generation |
| Material review | generated_materials records with NEEDS_USER_REVIEW, APPROVED and REJECTED | Implemented | Reuse |
| Material versioning | Multiple records can be created, but there is no explicit material version or profile-version provenance field | Partial | Add explicit version/provenance only as part of the feature data contract |
| Automatic generation opt-in | Existing draft endpoints are manually invoked; no generation policy consumes a persistent opt-in | Not implemented | Required new capability |
| Execution preferences/consents | MANUAL, APPROVAL_REQUIRED, AUTONOMOUS preference and DRAFT/AUTOFILL/SUBMIT consent persistence | Persistence implemented; enforcement incomplete | Do not equate AUTONOMOUS with automatic generation |
| Application handoff | Session prepare route requires explicit handoff consent and approved materials; reuses ApplicationService and application_events | Implemented, user-guided | Reuse; never silently submit |
| Browser overlay | Extension popup only; no side panel or injected overlay implementation | Not implemented | Build after shared preparation API is stable |
| Database | SQLite migrations and persistence | Implemented for current deployment shape | PostgreSQL adapter and migration remain production work |
| Background work | SQLite outbox and worker invoked in the API process | Implemented for single-node operation | Reuse as current development path; replace/abstract for horizontally scaled production |
| File storage | Local private filesystem | Implemented for current deployment shape | Private object storage remains a production requirement |
| Tenant isolation | User and tenant scoping is present in core records and integration tests | Implemented baseline | Preserve in every new query and relationship |
| Organisation membership | Registration creates a tenant workspace for the account; no multi-user tenant membership model was found | Not implemented | Do not assume team/organisation tenancy exists |

## 4. Verified implementation details

### 4.1 Existing intake and URL handling

The existing launcher route is /launch?url=<encoded-url>. The API accepts intake at POST /api/v1/instant-apply/intakes and returns an intake session. The session API supports retrieval, retry and cancellation.

The intake service persists:
- the tenant/user-owned session;
- an idempotency record;
- a durable outbox record;
- an optional bounded extension snapshot.

The extraction path validates public HTTPS destinations and revalidates redirects. The current network implementation is IPv4-only; IPv6 is not implemented. The extractor parses schema.org JobPosting JSON-LD first and uses HTML metadata as a fallback. It is not a universal scraper and does not prove permission to collect or republish a source's content.

**Decision:** extend the existing launcher. If product naming requires /prepare, add it as an explicit alias or redirect after contract review; do not replace the working /launch route without a migration reason.

### 4.2 Candidate facts and CV documents

The current profile_facts table is keyed by user and fact key. It does not contain a candidate profile foreign key. The profile facts API reads and writes the user's tenant-scoped fact set.

The current CV document workflow supports upload, list and delete. CV metadata is stored in cv_documents and the file bytes are stored under random keys in a private local directory. The storage service validates PDF/DOCX signatures and size; production upload rejects when malware scanning is unavailable or the file is infected.

No candidate profile aggregate, profile-specific CV association, profile version, or CV-to-text extraction pipeline was found. The existing matching code uses profile facts, not parsed CV document content. The session matching/drafting helper loads all profile facts for the authenticated user and tenant.

**Consequence:** the user's selected-profile requirement cannot be satisfied by simply adding a profile dropdown. The domain and persistence model must first represent separate profiles and ensure matching/drafting receive only facts belonging to the selected profile.

### 4.3 Matching, evidence and materials

The matching package currently provides:
- scoreJob: deterministic keyword and stated-preference overlap, not a learned model or hiring prediction;
- assessRequirements: user-answer-driven evidence states;
- draftApplicationMaterials: cover-letter draft;
- draftTailoredCv: evidence-backed tailored CV content;
- draftScreeningAnswers: answers for user-pasted employer questions.

Requirement evidence is persisted per Instant Apply session. A fact must be explicitly linked and user-confirmed before it is a VERIFIED_MATCH. Word overlap only suggests facts; it does not assert the candidate has a qualification.

The generated_materials table already links a material to exactly one feed job or Instant Apply session. It stores claims, warnings and review status. The existing review API supports approval/rejection. It does not currently pin a selected candidate profile/version or provide an explicit version number.

**Decision:** reuse these services and records. Add profile provenance and versioning only where the new requirements demand it. Do not build a second material store.

### 4.4 Consent and automatic generation

The execution settings package persists one preference per user/tenant and scoped consent records. Current preference modes are MANUAL, APPROVAL_REQUIRED and AUTONOMOUS. Consent scopes include DRAFT, AUTOFILL and SUBMIT, with expiry and revocation.

However, the execution schema and project status explicitly distinguish persisted preferences from an operational policy/orchestrator. The existing Instant Apply draft routes are invoked by explicit user actions. No generation worker checks an opt-in preference before automatically generating materials.

**Decision:** implement a dedicated, enforceable generation policy. It may reuse the existing DRAFT consent record if its meaning and enforcement are made precise, but must not use AUTONOMOUS application-execution mode as a proxy for document-generation opt-in. The generation policy must also constrain material types, selected profile, budget, revocation and duplicate work.

### 4.5 Application handoff

The existing Instant Apply prepare route requires explicit consent and 1–10 materials that belong to the session and are approved. It reuses ApplicationService.create and application_events. The response returns the employer URL and states automatedSubmission=false.

**Decision:** reuse this handoff. Automatic document generation must not imply automatic form filling or application submission.

### 4.6 Chrome extension

The current extension is Manifest V3 with a popup. It uses a PKCE-bound one-time authorization handoff, short-lived scoped extension credentials in chrome.storage.session, optional host permission and bounded page capture after a user gesture. The server routes the snapshot through the same intake service.

The extension does not currently implement a side panel or persistent page overlay. Its current scopes do not grant profile/CV/application access.

The latest project status records that a manual Chrome smoke test passed after PR #7 fixes, with a post-Disconnect storage check still to confirm. Production API origin, published extension ID, privacy notice and store review remain separate distribution gates.

**Decision:** keep the extension a thin client. Build the overlay/side panel later against the shared preparation APIs; do not add domain logic or a separate backend to the extension.

## 5. Required additions for the approved product decisions

The product owner has selected:
- generation policy: opt-in automatic generation;
- candidate profile: user explicitly selects a profile for each job;
- default experience: analysis-first;
- entry experiences: analysis-first, instant URL preparation and extension overlay;
- all entry experiences must converge on one preparation engine.

The following are therefore genuine gaps, not duplicate services to create:

### A. Candidate profile aggregate

Add a named candidate profile concept that owns or references:
- profile name and target-role intent;
- profile-specific facts;
- one or more approved CV documents;
- a version or immutable snapshot identifier;
- tenant/user ownership and lifecycle state.

The preparation session must record the selected profile and exact profile version/snapshot. Matching and material generation must receive only facts from that selected profile.

Migration strategy to design in M1: create a default profile for each existing user and associate existing profile facts with it so current users do not lose their data. Preserve existing APIs during a compatibility period or version their behavior deliberately. Do not silently treat every uploaded CV as a separate profile.

### B. Per-job profile selection

Add an authenticated, owner/tenant-scoped operation to select a profile for an intake session. A preparation must not run candidate-specific matching or generation until a valid profile is selected. If the selected profile changes after analysis, invalidate/recompute the assessment before generating materials.

### C. Generation opt-in and policy enforcement

Define a user-controlled automatic-generation preference, per-job selection of permitted material types, a generation budget, and explicit revocation behavior. The server must enforce these rules before enqueueing or executing generation.

Default behavior when opt-in is absent, expired, revoked or invalid: analyse only and wait for a user action. Generation must be idempotent and budget-checked. It creates drafts only; employer submission remains a separate user-guided action.

### D. Material provenance and versioning

Pin each generated material to:
- the preparation/session;
- selected candidate profile ID and version/snapshot;
- the job snapshot/content hash;
- the generation policy/consent version;
- source facts/requirement evidence used;
- material type and revision/version.

Reuse generated_materials and its review workflow. Decide whether explicit version columns or versioned immutable records best fit the existing data model before writing a migration.

### E. Entry experience integration

Keep /launch?url= as the current working URL launcher. Analysis-first remains the default. Instant mode may auto-generate only when the user has enabled the opt-in policy and a profile is selected. The extension overlay/side panel is a later client surface that calls the same API and requires user-reviewed page capture.

## 6. Production and scale constraints (separate from feature completeness)

The audited runtime is SQLite-backed. The Instant Apply outbox is processed by the API process and is single-node oriented. CV files use local filesystem storage. A PostgreSQL migration plan exists, but no production PostgreSQL adapter was found in the audited tree.

The 10,000 requests/minute target is an aspiration, not a verified capacity result. The existing CI and local smoke checks do not prove that throughput. Before production scale claims, implement and test:
- PostgreSQL persistence and tenant-aware constraints/indexes;
- distributed durable workers/queue with bounded concurrency and idempotent handlers;
- private shared object storage for CVs and materials;
- tenant/user/provider budgets and rate limits;
- representative load, soak, failure-recovery and backup/restore tests;
- production observability and deployment rollback procedures.

These platform gates should be tracked separately from the URL-prefix feature's functional acceptance.

## 7. Documentation drift found during the audit

The source and latest main CI evidence are newer than several status statements:
- docs/instant-apply.md still describes IA-2 as in progress and says matching/material orchestration is unimplemented, while the audited source includes session matching, requirement evidence, tailored CV/screening drafts and the approval-gated handoff.
- docs/phases/instant-apply.md contains older IA-2 verification/status wording.
- docs/PROJECT_STATUS.md identifies an earlier main head and CI run than the audited main commit ee0ecd8 and CI run #458.
- The first-line summary in memory.md is older than its later IA-3a/3b/3c/3d entries.

These discrepancies do not erase the implementation evidence, but they must be reconciled before M1 implementation so agents do not follow stale status text.

## 8. Reuse map — do not duplicate

| Need | Reuse |
|---|---|
| URL launch and intake | apps/api launcher + packages/instant-apply |
| Public page retrieval and parsing | packages/extraction |
| Extension snapshot and authorization | apps/extension + packages/identity + Instant Apply intake |
| Candidate facts | profile_facts API and repository logic, extended with profile ownership |
| CV files | packages/storage and cv_documents, extended with profile association |
| Matching and evidence | packages/matching |
| Draft persistence and review | generated_materials and existing material routes |
| Application tracking/handoff | packages/applications and application_events |
| Consent records | packages/execution, after defining generation-specific semantics and enforcement |
| Tenant isolation | existing authenticated user/tenant context and repository predicates |

Do not create:
- a second job-intake service;
- a second scraper or extraction backend;
- a second candidate-facts store;
- a second generated-materials table;
- a second application lifecycle;
- an extension backend;
- a microservice for this feature.

## 9. M0 exit decision

**M0 — COMPLETE.**

Exit criteria satisfied:
- [x] Current repository structure and relevant packages inspected.
- [x] Existing intake, extraction, matching, profile facts, CV storage, materials, application handoff, extension, consent and persistence capabilities mapped.
- [x] Exact reuse boundaries identified.
- [x] Missing candidate-profile selection and generation opt-in enforcement identified.
- [x] Production infrastructure limits separated from feature work.
- [x] Documentation drift recorded.
- [x] Latest main CI evidence inspected: run #458 succeeded on Node 24, Node 26 and Chromium browser E2E.

Not performed by this audit:
- no runtime code or database migration changed;
- no local tests were executed by the auditor;
- no production deployment, live-source authorization or 10k/min capacity claim was made.

## 10. Next milestone — M1 design and contract

Before implementing the URL-prefix feature:
1. Reconcile stale Instant Apply and project-status documentation against current main.
2. Define CandidateProfile, profile-specific facts, CV association and profile version/snapshot semantics.
3. Define the session profile-selection contract and migration/backfill from existing global profile facts.
4. Define generation opt-in, DRAFT consent semantics, material allowlist, budget enforcement and revocation behavior.
5. Define material provenance/versioning and idempotent generation job contracts.
6. Preserve /launch?url= and specify any /prepare alias deliberately.
7. Define extension overlay/side-panel behavior as a client-only integration over the shared APIs.

M1 must produce the reviewed PRD, architecture, domain model, API contract, database migration plan, generation policy and test matrix before feature implementation begins.
