# Job Preparation Generation Policy (M1)

**Policy version:** `generation-v1`

## Default behavior

- Generation is disabled for every user until explicitly enabled.
- Job analysis and deterministic matching may run without generation consent once a candidate profile is explicitly selected.
- Enabling the global preference does not generate any material by itself.
- A per-job consent is required before each allowed material type can be generated.
- The user triggers generation; no background or automatic generation is performed by this milestone.
- Employer form filling and submission are not part of generation.

## Consent contract

A per-job consent binds one extracted session and its selected profile version. It includes:
- allowed types: `COVER_LETTER`, `TAILORED_CV`, `SCREENING_ANSWERS`;
- maximum material count (1–5, bounded by the user's configured per-job maximum);
- policy version and timestamps;
- expiry (default 24 hours, maximum seven days);
- revocation timestamp.

The service rejects generation when the preference is disabled, consent is absent/expired/revoked, the material type is not allowed, or the count is exhausted. The UI must display the material types and budget before consent is granted.

## Revocation

- Disabling the global preference revokes every active generation consent for the user/tenant.
- Changing a session's selected profile revokes that session's active consent.
- A candidate can revoke a session's consent at any time.
- Revocation blocks future generation. It does not delete materials already created; deletion/retention is governed by existing data controls.

## Safety and provenance

- Facts are selected from the shared library and pinned in the session snapshot.
- Only verified facts and candidate-confirmed profile wording may be used as verified claims.
- Every generated material stores profile ID/version, consent ID, material version and source fact IDs.
- Every material begins in `NEEDS_USER_REVIEW`.
- No material is silently approved or sent to an employer.
- Generation consent is distinct from the existing `DRAFT`/`AUTOFILL`/`SUBMIT` external execution consents. It does not authorize an external side effect.

## Budget

The initial budget is a count limit, not a monetary guarantee. The API rechecks the active consent, selected profile version and remaining count inside the same write transaction that inserts a material, so concurrent requests cannot exceed the approved count. This is not yet an idempotency-key guarantee; duplicate client retries within the remaining budget are a separate follow-up. A later model-backed generator must add token/cost ceilings, provider routing and an idempotent queue before enabling background generation. This deterministic baseline does not claim external LLM spend or automatic execution.
