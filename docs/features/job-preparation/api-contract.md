# Job Preparation API Contract (M1–M2)

All routes use the existing `/api/v1` prefix, HttpOnly session authentication, server-derived user/tenant context, no-store responses and the standard `{ data }` / `{ error }` envelopes. All IDs are opaque.

## Candidate profiles

| Method | Path | Request | Success |
|---|---|---|---|
| GET | `/api/v1/candidate-profiles` | — | `200 { data: CandidateProfileSummary[] }` |
| POST | `/api/v1/candidate-profiles` | `{ name, summary?, facts: [{ factId, presentationOverride? }], cvDocumentIds: string[] }` | `201 { data: CandidateProfile }` |
| GET | `/api/v1/candidate-profiles/:id` | — | `200 { data: CandidateProfile }` |
| PATCH | `/api/v1/candidate-profiles/:id` | Any of `name`, `summary`, `facts`, `cvDocumentIds` | `200 { data: CandidateProfile }` |
| POST | `/api/v1/candidate-profiles/:id/facts/:factId/confirm-presentation` | — | `200 { data: CandidateProfile }` |

Facts and CV IDs must already belong to the authenticated user and tenant. Empty arrays intentionally mean select none. Profile updates create a new immutable version.

## Session profile selection

| Method | Path | Request | Success |
|---|---|---|---|
| POST | `/api/v1/instant-apply/sessions/:sessionId/profile` | `{ profileId }` | `200 { data: { profileId, profileVersion, facts, cvDocuments, selectedAt } }` |
| GET | `/api/v1/instant-apply/sessions/:sessionId/profile` | — | `200 { data: ProfileSnapshot }` |

Selection is allowed only after extraction. Re-selection replaces the session snapshot and revokes the session's active generation consent. There is no implicit default profile.

## Generation preference and per-job consent

| Method | Path | Request | Success |
|---|---|---|---|
| GET | `/api/v1/generation-preference` | — | `200 { data: { enabled, maxMaterialsPerJob, updatedAt } }` |
| PATCH | `/api/v1/generation-preference` | `{ enabled: boolean, maxMaterialsPerJob?: 1..5 }` | `200 { data: preference }` |
| GET | `/api/v1/instant-apply/sessions/:sessionId/generation-consent` | — | `200 { data: consent|null }` |
| POST | `/api/v1/instant-apply/sessions/:sessionId/generation-consent` | `{ materialTypes: string[], maxMaterials?: 1..5, expiresAt?: ISO8601 }` | `201 { data: consent }` |
| POST | `/api/v1/instant-apply/sessions/:sessionId/generation-consent/revoke` | — | `200 { data: revokedConsent }` |

The global preference defaults to disabled. Per-job consent requires an explicitly selected profile and enabled preference. Consent defaults to 24 hours and cannot exceed seven days.

## Existing preparation routes with new preconditions

- `POST /api/v1/instant-apply/sessions/:id/match` requires a selected profile snapshot and uses only its facts.
- `GET /api/v1/instant-apply/sessions/:id/requirements` requires a selected profile snapshot and exposes only selected facts.
- `PUT /api/v1/instant-apply/sessions/:id/requirements/:index` accepts a fact ID only when that fact is in the selected profile snapshot.
- `POST .../draft-materials`, `POST .../tailored-cv`, and `POST .../screening-answers` additionally require enabled generation preference, active session consent, an allowlisted material type and remaining material budget.
- Employer handoff rejects drafts whose profile ID/version differs from the currently selected session snapshot; after changing profiles, regenerate and review the materials.
- Materials persist profile/version, consent ID and source fact IDs. Existing review and employer handoff rules remain unchanged.

## Errors

- `400 VALIDATION`: invalid payload or IDs.
- `401 AUTH_REQUIRED`: no valid session.
- `404 NOT_FOUND`: resource is not owned by this user/tenant or does not exist.
- `409 CONFLICT`: session not extracted or stale profile state. `PROFILE_REQUIRED` means no profile has been selected; `PROFILE_VERSION_MISMATCH` means one or more drafts were created from a different profile snapshot than the one currently selected.
- `403 GENERATION_DISABLED`: generation preference is off.
- `403 CONSENT_REQUIRED`: missing, expired, revoked or insufficient per-job consent.
- `409 BUDGET_EXHAUSTED`: per-job material limit reached.
- `429 RATE_LIMITED`: bounded per-user/tenant request limit exceeded.

The exact HTTP status mapping must remain consistent with the route's domain error handler. No endpoint accepts client-supplied user or tenant IDs as authority.
