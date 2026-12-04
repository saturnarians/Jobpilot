# Data boundaries: what JobPilot stores, and what stays in the user's browser

**Decision (2026-12-04):** JobPilot stores everything the product needs to tailor, track and bill, and stores **no external logins or session cookies**. Users sign in to LinkedIn, Workday, Greenhouse or Indeed in their own Chrome; the extension fills the page there using profile data fetched from the JobPilot API with JobPilot's own short-lived token.

| Data | Where it lives | Tables / code | Status |
|---|---|---|---|
| SaaS account (email, password hash, sessions, tenant) | JobPilot database | `users`, `tenants`, `sessions` (`packages/identity`) | Implemented |
| Profile (name, phone, location, links, skills, work history, education) | JobPilot database | `profile_facts` (key/value with confirmation), `candidate_profiles`, `candidate_profile_facts` | Implemented as key/value facts; structured work-history and education records are not built yet |
| Resume files | JobPilot private storage + metadata in database | `cv_documents`, `CV_STORAGE_DIR` (malware-scanned in production) | Implemented |
| Tailored materials (CV highlights, cover letters, screening answers) | JobPilot database | `generated_materials` with provenance and review status | Implemented |
| Saved application answers | JobPilot database; sensitive categories **encrypted** | `application_answers` (`docs/operations/encryption-keys.md`) | Implemented (off by default) |
| Job tracker and history | JobPilot database | `applications`, `application_events`, `saved_jobs`, `application_outcomes`, `prefill_rehearsals` | Implemented |
| Billing and subscription | JobPilot database (customer and subscription ids only); card data stays with the payment provider | — | **Not built yet** |
| External logins and cookies (LinkedIn, Workday, Indeed, Greenhouse accounts) | **User's browser only** | none, by design; a test fails if a credential or cookie table or column appears | Enforced |

## How a fill works

1. The user signs up on JobPilot, uploads a CV and confirms profile facts (JobPilot database).
2. The user signs in to the employer portal normally in Chrome.
3. On the application page, the user clicks **Fill** in the extension side panel. The extension calls `GET /api/v1/instant-apply/sessions/:id/fill-data` with its scoped JobPilot token (`instant_apply:fill:read`, 15 minutes, `chrome.storage.session`) and gets confirmed facts, approved drafts and, if their switches are on, saved answers.
4. The extension fills empty visible fields in that tab and never submits. The portal's password and cookies never leave the browser.

The server-side Stagehand rehearsal (`docs/features/prefill-rehearsal.md`) only opens **public** Greenhouse/Lever forms that need no account. When a portal asks for a sign-in, it stops and tells the user to continue in their own Chrome with the extension.

## Why

- A database leak cannot expose users' LinkedIn, Gmail or Workday accounts, because those credentials are never collected.
- Password changes and 2FA on external sites don't break anything: the user's own session keeps working.
- No product value is lost: tailoring, tracking and billing all run on data JobPilot legitimately holds.

## Gaps before launch

1. Billing (subscription, plan limits, invoices) with a payment provider; store only provider ids and plan state.
2. Structured work history and education records (today they are free-form facts).
3. A data export and account deletion flow covering every row above, including CV files and screenshots.
