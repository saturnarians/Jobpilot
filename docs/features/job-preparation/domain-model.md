# Job Preparation Domain Model (M1)

## Aggregates

### CandidateProfile

Owned by one user and tenant. Contains a name, optional summary, monotonically increasing version, selected fact associations and selected CV document associations.

- Facts and CV documents remain owned by the shared library.
- Profile association order is explicit.
- A profile can have zero or more selected facts and zero or more selected CVs.
- A profile-specific presentation override is not a change to the canonical fact.
- An override starts unconfirmed; only a candidate confirmation makes it eligible for matching/material presentation.
- Profile versions are immutable snapshots, not mutable audit labels.

### Shared ProfileFact

Existing `profile_facts` is the canonical library. Facts retain source and candidate-confirmed verification state. A fact edit resets verification as it does today. The same fact may be selected by multiple profiles.

### CvDocument

Existing private `cv_documents` metadata and storage remain authoritative. A profile selects metadata records; it does not duplicate file bytes. CV parsing is not introduced in this milestone.

### InstantApplySession

Existing session aggregate retains URL intake, extraction status, job snapshot and outbox lifecycle. After extraction, the candidate explicitly selects a CandidateProfile. The selected profile ID and version are recorded on the session and a full immutable profile snapshot is stored.

Changing the selected profile replaces the session snapshot and revokes any active generation consent. A previous generated material still points to the exact profile/version and fact IDs used when it was created.

### GenerationPreference and GenerationConsent

GenerationPreference is user/tenant-scoped and disabled by default. GenerationConsent is session-scoped and binds:
- session, user and tenant;
- selected profile ID and version;
- allowed material types;
- maximum number of materials;
- policy version, grant/expiry/revocation timestamps.

The preference is a broad opt-in. The consent is the narrow per-job authorization. Neither is permission to submit applications.

### GeneratedMaterial

Existing review workflow remains authoritative. New provenance fields identify profile/version, consent ID, material version, source fact IDs and optional source CV document ID. Materials remain `NEEDS_USER_REVIEW` until the candidate approves them.

## Invariants

1. No session matching, evidence checklist or generation without an explicit profile snapshot.
2. Every selected fact/CV belongs to the same authenticated user and tenant as the profile.
3. A session snapshot never changes when the profile changes later.
4. An unconfirmed presentation override is never used as evidence or generated content.
5. Generation requires both enabled preference and a current session consent that includes the requested material type.
6. Consent is bounded by expiry and material count; revocation and disabling preference block subsequent generation.
7. A generated material cannot be handed to an employer until the existing review status is `APPROVED`.
8. Handoff materials must all match the session's currently selected profile ID/version; stale drafts must be regenerated.
9. Employer submission remains manual and outside JobPilot.

## State transitions

```text
Profile: create(version=1) -> update(version+1) -> archive (future API)
Session: EXTRACTED -> PROFILE_SELECTED(snapshot) -> MATCHED -> MATERIALS_REVIEWED -> USER_GUIDED_HANDOFF
Generation: DISABLED -> ENABLED -> SESSION_CONSENT_GRANTED -> (generate within allowlist/budget) -> REVOKED/EXPIRED
Material: NEEDS_USER_REVIEW -> APPROVED | REJECTED
```

## Presentation override policy

The candidate may tailor how a fact is described in a particular profile. The original fact is always retained as `canonicalValue`. The override is stored separately, starts unconfirmed, and is only exposed to matching/material composition after the candidate confirms it. Confirmation is an attestation about the wording, not independent verification of the underlying qualification.
