# Data boundaries: what JobPilot stores, and what stays in the user's browser

**Decision (2026-12-04):** User credentials stay in the browser. The backend stores the structured resume/profile (JSON Resume) and generates tailored answers through its API; it stores **no external logins or session cookies**. Users sign in to LinkedIn, Workday, Greenhouse or Indeed in their own Chrome; the extension fills the page there using profile data fetched from the JobPilot API with JobPilot's own short-lived token.

| Data | Where it lives | Tables / code | Status |
|---|---|---|---|
| SaaS account (email, password hash, sessions, tenant) | JobPilot database | `users`, `tenants`, `sessions` (`packages/identity`) | Implemented |
| Structured resume (basics, work history, education, skills, projects, certificates, languages) | JobPilot database | `resume_profiles` (one versioned JSON Resume document per user, `packages/resume`), `GET/PUT/DELETE /api/v1/resume`, `GET /api/v1/resume/export` | Implemented |
| Confirmed profile facts and per-job profiles | JobPilot database | `profile_facts`, `candidate_profiles`, `candidate_profile_facts` | Implemented; confirmed facts take precedence over resume fields with the same key |
| Resume files | JobPilot private storage + metadata in database | `cv_documents`, `CV_STORAGE_DIR` (malware-scanned in production) | Implemented |
| Tailored materials (CV highlights, cover letters, screening answers) | JobPilot database | `generated_materials` with provenance and review status; screening answers generated via API from linked facts + resume lines, each answer citing its source | Implemented; approved answers flow to the extension |
| Saved application answers | JobPilot database; sensitive categories **encrypted** | `application_answers` (`docs/operations/encryption-keys.md`) | Implemented (off by default) |
| Job tracker and history | JobPilot database | `applications`, `application_events`, `saved_jobs`, `application_outcomes`, `prefill_rehearsals` | Implemented |
| Billing and subscription | JobPilot database (Paystack customer and subscription codes, plan state); card data stays with Paystack | `billing_accounts`, `billing_checkouts`, `billing_events` (`docs/features/billing.md`) | Implemented, off until configured |
| Telegram link (chat id, Telegram user id, screenshot preference) and personal access tokens (SHA-256 hashes) | JobPilot database | `telegram_links`, `api_tokens` (`docs/features/remote-apply.md`) | Implemented; no Telegram or Gmail login is stored |
| The user's own key for a decision model | JobPilot database, **encrypted** and never shown again | `decision_keys` (`docs/features/step-chooser.md`) | Implemented; an AI service key, not a login to a job site |
| External logins and cookies (LinkedIn, Workday, Indeed, Greenhouse, Gmail accounts) | **User's browser only** | none, by design; a test fails if a credential or cookie table or column appears | Enforced. Email applications get a Gmail compose link, never a send |

## How a fill works

1. The user signs up on JobPilot, uploads a CV and confirms profile facts (JobPilot database).
2. The user signs in to the employer portal normally in Chrome.
3. On the application page, the user clicks **Fill** in the extension side panel. The extension calls `GET /api/v1/instant-apply/sessions/:id/fill-data` with its scoped JobPilot token (`instant_apply:fill:read`, 15 minutes, `chrome.storage.session`) and gets confirmed facts, resume fields (name, email, phone, location, LinkedIn, GitHub, current company and title), approved drafts, approved screening answers and, if their switches are on, saved answers.
4. The extension fills empty visible fields in that tab and never submits. The portal's password and cookies never leave the browser.

The server-side Stagehand rehearsal (`docs/features/prefill-rehearsal.md`) only opens **public** Greenhouse/Lever forms that need no account. When a portal asks for a sign-in, it stops and tells the user to continue in their own Chrome with the extension.

## Why

- A database leak cannot expose users' LinkedIn, Gmail or Workday accounts, because those credentials are never collected.
- Password changes and 2FA on external sites don't break anything: the user's own session keeps working.
- No product value is lost: tailoring, tracking and billing all run on data JobPilot legitimately holds.

Users can download everything above and delete their account permanently from `/account` (`docs/features/account-data.md`); the resume is edited at `/resume`.

## Gaps before launch

1. A live Paystack test-mode run, and a privacy policy stating backup retention for deleted accounts.
