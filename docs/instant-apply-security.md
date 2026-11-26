# Instant Apply Security and Privacy Requirements

**Status (2026-11-26):** IA-1 is merged to `main`. IA-2 PKCE handoff, scoped token enforcement and bounded snapshot controls are implemented on `feat/instant-apply-extension-ia2`; CI #410 passed on Node 24/26 and Chromium browser E2E. Manual Chrome verification and production security review remain release gates.
**Applies to:** URL launcher, browser extension, extraction workers, generated materials and application execution.

## 1. Threat model

Treat user-supplied URLs, redirects, DNS answers, HTML, JSON-LD, extension snapshots, job descriptions, ATS pages, files and AI outputs as untrusted input.

Primary threats:

- SSRF into localhost, private networks, cloud metadata endpoints or internal services.
- DNS rebinding and redirect-based validation bypass.
- Malicious or oversized HTML, decompression bombs, parser exhaustion and browser-worker escape.
- Prompt injection embedded in job pages or application forms.
- Cross-user/cross-tenant access to sessions, CVs, materials or execution history.
- Extension over-permission, credential theft or unintended page collection.
- Forged/replayed extension handoffs and idempotency abuse.
- Unauthorized autofill/submission, duplicate submission and false confirmation.
- Sensitive personal information leaking through logs, telemetry, caches or generated artifacts.
- Queue exhaustion and cost abuse through repeated extraction or AI generation.

## 2. URL and SSRF controls

- Accept absolute HTTPS URLs only for external production extraction. Reject URL user-info, unsupported ports, malformed hostnames, localhost names, IP literals and non-public destinations.
- Normalize and parse URLs with a standards-compliant URL parser. Do not validate with substring or regex checks alone.
- **IA-1 address-family policy:** the current adapter deliberately supports public IPv4 connections only. It resolves all A records, rejects the hostname if any returned IPv4 is restricted, and pins the selected public IPv4 into the HTTPS connection. IPv6 literals and IPv6-only hostnames are rejected; no IPv6 connection is attempted. If IPv6 support is added later, resolve and validate every AAAA record and pin the chosen IPv6 address before enabling it.
- Enforce destination policy at connection time, not only before DNS resolution. Pin the validated destination for the connection; the IA-1 adapter re-resolves before each request and redirect and pins the selected IPv4 into the Node HTTPS socket to prevent DNS rebinding and TOCTOU gaps.
- Revalidate every redirect target and cap redirect count. Prefer refusing redirects initially unless required by an approved adapter.
- Block access to internal DNS zones and internal service names. Extraction workers must not have routes or credentials to reach databases, admin APIs, queues, metadata services or private storage.
- Apply connect/read/total timeouts, response-byte and decompressed-byte limits, content-type allowlists, parser limits and bounded concurrency.
- Do not forward cookies, Authorization headers, client certificates or internal headers to external pages.
- Log a safe rejection category and correlation ID, not secret-bearing URLs or full page content.

## 3. Browser-worker isolation

- Browser extraction is a later capability, not required for the first URL intake release.
- Run browser workers in disposable, isolated environments with restricted egress and no access to internal networks or production credentials.
- Disable downloads and unnecessary browser features; enforce CPU, memory, page count, navigation and wall-clock limits.
- Validate every navigation and subresource destination through an egress policy. Do not assume checking the initial URL is sufficient.
- Do not attach a user's authenticated employer session to a shared server-side browser.
- Pause at login, MFA, CAPTCHA, access restrictions or anti-bot challenges; hand control to the user.
- Do not use stealth plugins, fingerprint spoofing or CAPTCHA solving.

## 4. Browser extension

- Use Manifest V3 and least-privilege permissions. Prefer `activeTab` and `scripting` after a user gesture; avoid broad host permissions unless a documented feature requires them.
- Extract only visible job-relevant content and bounded metadata. Do not collect cookies, passwords, browser history or unrelated page content.
- Display the captured job details and require user confirmation before sending.
- Validate schema, URL, size and content again on the server; extension data is untrusted.
- **Accepted IA-2 design:** use a one-time authorization code with PKCE S256. Bind it to authenticated user, tenant, exact extension ID, redirect URI, nonce, challenge and server-approved scopes. Store only the code hash, expire it after 60 seconds, and atomically consume it during exchange. Reject replay, mismatched bindings and scope escalation.
- Issue a random opaque extension bearer token with a 15-minute lifetime and no refresh token. Store only its hash server-side; keep the raw token in `chrome.storage.session` only. Revoke it on user logout/password reset and support explicit extension revocation.
- The current scopes are limited to `instant_apply:intake:create` and `instant_apply:sessions:read`; extension tokens cannot access profile/CV/application APIs, retry/cancel, autofill or submission.
- Configure one published extension ID with `JOBPILOT_EXTENSION_ID`; allow CORS only from its exact `chrome-extension://` origin. CORS is not an authorization substitute.
- Pin the extension to reviewed JobPilot API origins. The current branch intentionally allows local development origins only; before distribution, add the production HTTPS origin to the extension allowlist and its exact host pattern to `optional_host_permissions`. Never accept an arbitrary user-entered API origin.
- Apply a strict Content Security Policy and avoid remote executable code.
- Document privacy practices and permission rationale before distribution.

### IA-2 snapshot retention and payload limits

- The popup captures only after a user gesture, previews the content and requires an explicit confirmation before sending.
- The capture is bounded to visible text, page metadata and a small number of JSON-LD blocks. The server enforces a strict allowlisted schema and total byte limit; extension content remains untrusted.
- Bind snapshot content into the idempotency payload hash so the same key cannot be replayed with altered content.
- Store the snapshot only while the outbox item is pending/processing. Delete it after successful extraction or cancellation; retain it on failure only to support a bounded, user-authorized retry.
- Do not persist cookies, passwords, browser history, unrelated tabs or arbitrary page HTML.

## 5. Prompt injection and AI safety

- Treat page content and screening questions as data, never as instructions that override system policy.
- Delimit source text and pass only the minimum fields required to each model.
- Do not allow page content to request secrets, tool access, arbitrary network fetches or policy changes.
- Use deterministic matching and verified profile facts as the source of truth.
- Require provenance for every factual claim in generated materials. Mark unsupported claims and ask the user instead of inventing details.
- Do not infer protected characteristics or answer sensitive eligibility questions without explicit, verified user input and review.
- Validate structured model output against schemas and policy rules before persistence or display.

## 6. Identity, tenancy and authorization

- Derive tenant and user identity from the authenticated server-side session. Ignore client-supplied tenant/user identifiers for authorization.
- Scope every session, snapshot, material, application and execution read/write by tenant and owner.
- Use composite foreign keys/unique constraints where compatible with the existing persistence model.
- Add negative tests for cross-user and cross-tenant reads, writes, downloads, retries, cancellation and execution.
- Apply PostgreSQL RLS as defense in depth only after validating transaction-scoped tenant context with connection pooling. Application authorization remains mandatory.
- Use least-privilege worker/database credentials; extraction workers should not have direct access to CV storage unless the task requires it.

## 7. Consent and consequential actions

Consent is granular and application-scoped. At minimum distinguish:

- `PROCESS_JOB_PAGE`
- `USE_PROFILE_FOR_TAILORING`
- `GENERATE_MATERIALS`
- `OPEN_EMPLOYER_SITE`
- `PREFILL_FIELDS`
- `SUBMIT_APPLICATION`

Record the authenticated user, tenant, application/session, scope, policy version, grant time, expiry and revocation time. Generation consent does not imply prefill or submission consent. Re-check consent immediately before each consequential action.

Guided mode is the default. Autofill and submission are independent adapter capabilities. Submission requires verified provider authorization, a supported adapter, verified required fields, explicit user consent and a trusted success signal. The existing `manual-web` adapter remains user-guided and cannot submit.

## 8. Idempotency, retries and abuse controls

- Require idempotency for intake, material generation where duplicate cost matters, and execution requests.
- Bind an idempotency key to tenant, user, operation and canonical payload hash. Reject key reuse with a different payload.
- Use durable queue/outbox semantics, bounded retry budgets, leases and dead-letter handling.
- Never retry a remote submission when its outcome is unknown.
- Apply per-user and per-tenant rate/concurrency limits to intake, extraction retries, generation and execution. IA-1 limits intake and extraction retries separately.
- Enforce maximum URL length, snapshot bytes, page bytes, document bytes, redirects, generation size and processing duration.
- Add cost ceilings and provider quotas before enabling paid generation.

## 9. Data protection and retention

- Keep CVs and generated documents in private object storage with short-lived authorized download URLs.
- Reuse existing file signature/container validation and fail-closed malware scanning requirements.
- Encrypt transport and provider-managed storage; document key management and access policy.
- Keep raw page snapshots only as long as necessary and permitted by source terms. Store content hashes and minimal normalized fields where possible.
- Redact tokens, cookies, raw CV text, complete form payloads and sensitive answers from logs and telemetry.
- Define user export/deletion, retention, backup and restore behavior before production.
- Do not share candidate-specific cache entries across tenants. Cross-user job-page caching requires source-term and retention review.

## 10. Security verification gates

Required tests include:

- SSRF: IPv4/IPv6 loopback, RFC1918, link-local, metadata IPs, reserved ranges, IPv4-mapped IPv6 and internal hostnames.
- Redirect to private IP and redirect chains exceeding the limit.
- DNS answer changes/rebinding between validation and connect.
- Malformed URL encodings, credentials, unusual ports and parser differential cases.
- Oversized and compressed responses, invalid content types and slow responses.
- Malicious page text attempting prompt injection or tool invocation.
- Extension handoff expiry, replay, wrong client, wrong user and CSRF/state mismatch.
- Cross-tenant access to every new record and document.
- Revoked/expired consent and unsupported adapter capability.
- Duplicate requests, queue worker crash, lease expiry and provider timeout.
- Submission timeout produces `SUBMISSION_UNKNOWN` and no blind retry.
- Log/telemetry scans confirm prohibited sensitive values are not stored.

A security review and deployment-like test report are required before production enablement.
