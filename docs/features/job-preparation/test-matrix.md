# Job Preparation Test Matrix (M1–M3)

| Area | Required evidence |
|---|---|
| Profile CRUD | Create/list/get/update; duplicate name; invalid names; empty selection; version increments; immutable old version |
| Shared facts | One fact selected by multiple profiles; profile-specific override does not mutate canonical fact |
| Presentation | Override starts unconfirmed; unconfirmed override is excluded; confirmed override appears only in the new profile/session snapshot |
| CV association | Only same-user/tenant CVs attach; order and primary CV persist; deleting a CV removes association safely |
| Tenant isolation | Cross-user and cross-tenant profile, fact, CV, session, snapshot and consent access denied/not found |
| Session selection | Requires extracted session; no implicit profile; selected profile version pinned; re-selection revokes consent |
| Historical integrity | Updating a profile/fact after session selection does not alter the session snapshot or old generated material provenance |
| Generation | Disabled by default; preference opt-in required; per-job consent required; allowlist enforced; expiry/revocation enforced; atomic budget enforcement under concurrent requests |
| Material provenance | Material stores profile/version, consent ID, type version and source fact IDs; starts NEEDS_USER_REVIEW; GET materials returns provenance |
| Handoff integrity | Reject materials generated from a different profile/version than the session's current snapshot; allow reviewed materials from the current version only |
| Existing safety | No automatic employer submission; only approved materials can be used for guided handoff |
| URL experiences | `/launch?url=` analysis-first; `/prepare?url=` instant flow; both create the same intake/session |
| Chrome side panel | Opens from extension action; uses existing capture consent, PKCE, session token and intake APIs; does not access CV/profile APIs |
| Accessibility | Keyboard focus, labels, live status, visible validation, mobile/responsive layout |
| Reliability | Idempotent intake, bounded inputs, no cross-tenant joins, safe error envelopes, cancellation/revocation |
| Scale | Representative deployment-like load/soak tests before any 10k requests/minute claim |

## Exit gates

- M1: design docs, invariants, API and migration plan reviewed.
- M2: migration + domain service + API routes + automated unit/integration tests pass on supported Node versions.
- M3: launcher/session UI and side panel are usable, accessible, and covered by browser/extension smoke tests.
- M1–M3 do not close PostgreSQL, real email, ClamAV, authorized source, private object storage, distributed queue, security review or production load-test gates.
