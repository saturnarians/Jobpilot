# Job Preparation Architecture (M1)

**Status:** Merged to `main` (PR #13); manual Chrome side-panel smoke test pending  
**Scope:** Candidate profiles, profile-pinned job preparation, generation consent, and the three JobPilot entry experiences  
**Decision baseline:** Shared Fact Library (B); profile-specific presentation is permitted only after explicit candidate confirmation.

## 1. Architecture decisions

1. Keep JobPilot a modular monolith. Do not split the workflow into microservices before measured throughput or ownership boundaries require it.
2. Candidate facts remain canonical and user/tenant-scoped. Profiles select facts and CV documents; they do not copy or own the underlying records.
3. A profile is an explicit career lens. A preparation session must pin one profile and its immutable version before matching, requirement evidence, or material generation.
4. Each session stores an immutable snapshot of the selected profile's fact values, verification states, presentation overrides and CV metadata. Later edits never rewrite past sessions.
5. Profile-specific wording is a separate presentation override. It is untrusted until the candidate confirms it; matching and generation use it only after confirmation. Canonical fact values remain preserved in the snapshot.
6. Generation is disabled by default. A candidate must enable generation in settings and grant a per-job consent that names allowed material types, a maximum count and expiry. Revocation and disabling generation invalidate active consents.
7. Material generation is a user-triggered operation. Enabling the preference does not silently generate documents. No employer form is filled or submitted.
8. Existing `/launch?url=` remains the analysis-first entry. `/prepare?url=` is an instant-preparation alias. Both use the same intake/session/domain services. The Chrome side panel is a thin client for the existing snapshot intake API.
9. SQLite is the primary database for the initial single-instance deployment (ADR-0002). Keep tenant ownership and persistence behind `DatabasePort` so PostgreSQL remains possible later; no PostgreSQL or multi-instance readiness is claimed.

## 2. Module boundaries

| Module | Owns | Must not own |
|---|---|---|
| `packages/candidate-profiles` | Profile lifecycle, selected fact/CV associations, profile versions, session snapshots, generation preference/consent | HTTP, HTML, file bytes |
| `packages/matching` | Deterministic matching, evidence assessment, grounded draft composition | User identity, database transactions |
| `packages/instant-apply` | URL intake, extraction lifecycle, session/outbox state | Profile selection policy |
| `packages/execution` | Existing external-action preferences and consents | Document-generation permission |
| `packages/persistence` | SQL schema and SQLite adapter | Product policy |
| `apps/api` | Authentication, tenant context, validation, rate limits, composition | Domain decisions embedded in route handlers |
| `apps/extension` | User-triggered page capture and session intake | Candidate facts, CVs, generation or application submission |

The API composition root is `apps/api/src/composition.ts` and routes live in `apps/api/src/routes/` (since 2026-12-04; previously all in `server.ts`); this work adds a focused domain package without pretending the entire server is fully hexagonal.

## 3. Request and data flow

```mermaid
flowchart TD
  Entry[URL launcher / prepare URL / Chrome side panel] --> Intake[Instant Apply intake]
  Intake --> Extract[Bounded job extraction]
  Extract --> Session[Owner-scoped preparation session]
  Session --> Profile[Explicit candidate profile selection]
  Profile --> Snapshot[Immutable profile version snapshot]
  Snapshot --> Match[Explainable match and requirement evidence]
  Match --> Consent{Generation preference enabled and per-job consent active?}
  Consent -->|No| Analysis[Analysis only; wait for user]
  Consent -->|Yes| Draft[User-triggered allowed material generation]
  Draft --> Review[Candidate reviews and approves each material]
  Review --> Handoff[Open employer page for manual completion]
  Handoff --> Submit[Candidate checks and submits on employer site]
```

## 4. Isolation and concurrency

- Derive `userId` and `tenantId` from the validated session; never accept ownership identifiers as authority from a client.
- Every profile, fact association, CV association, session snapshot, consent and material query is scoped by both user and tenant.
- Composite foreign keys prevent cross-owner associations even if a route validation is bypassed.
- Use bounded request bodies, maximum 100 selected facts, maximum 10 CVs, maximum 5 materials per session and per-user rate limits.
- Profile updates are transactional and create an immutable version row. Session snapshots are copied once at selection and remain independent of future profile changes.
- A session profile change revokes its active generation consent. A global generation preference turned off revokes all active generation consents for that user/tenant.

## 5. Scale and reliability posture

The 10,000 requests/minute objective is a future capacity target, not a current performance claim. The initial deployment is one API instance on SQLite (ADR-0002). Only a future multi-instance deployment would require PostgreSQL, independent outbox workers, distributed rate limits and shared object storage; until then, test transaction isolation and tenant predicates under representative single-instance load. The profile service must remain stateless between requests; immutable snapshots make reads deterministic and suitable for caching by tenant/session/version.

## 6. Security and privacy

- No default profile, silent profile substitution or implicit fact inheritance.
- Unverified facts remain unverified; confirmed profile presentation does not upgrade the canonical fact's verification state.
- CV files are not parsed by this feature. Only private CV metadata is attached to a profile snapshot.
- Generated materials retain profile/version, generation-consent and source-fact provenance.
- Job descriptions and extension page content remain untrusted inputs.
- The browser extension remains unable to read CVs, candidate facts or generated materials.

## 7. Consequences and trade-offs

Shared facts avoid duplicate truth records and support multiple career directions. The cost is more complex associations and snapshotting. Immutable snapshots add storage, but preserve reproducibility and prevent retroactive changes to applications. Generation consent adds friction, but protects candidate agency and prevents unexpected costs or claims.
