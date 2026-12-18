# Remote apply: Telegram bot and MCP server

**Status:** Implemented. Off until configured: the bot needs a token from
@BotFather, the MCP server needs a personal access token, and submitting needs the autopilot submit switches.
**Decisions:** ADR-0001, ADR-0002, [ADR-0003 (approved submit)](../adr/0003-approved-submit-from-review.md),
[data boundaries](../architecture/data-boundaries.md).

## 1. What it does

Send a job link from Telegram, or ask an AI assistant (Claude Desktop, Claude Code, Cursor…) to apply. JobPilot:

1. reads the job page (Instant Apply extraction),
2. fills a server-side copy of the public application form with your confirmed facts and CV (prefill rehearsal),
3. sends you the review: which fields it filled and checked, what still needs you, and a screenshot,
4. submits **only when you tap Submit** in Telegram or on the application's page in JobPilot (an AI assistant cannot), and only if a fresh fill matches what you reviewed,
5. reports the outcome: submitted (confirmation page seen), not confirmed (check your email), or what needs you.

Postings that ask for applications by email get a ready draft (to, subject, body) with an **Open in Gmail** button.
You attach your CV and send it yourself: JobPilot never holds your Gmail login or token.

| Piece | Where |
|---|---|
| Request lifecycle shared by every channel | `packages/remote-apply/src/remote-apply-service.ts` (migration 035) |
| Email applications (address detection, Gmail compose link) | `packages/remote-apply/src/email-apply.ts` |
| Approved submit (plan fingerprint) | `packages/browser-prefill/src/prefill-rehearsal.ts`, `prefill-service.ts` (migration 034) |
| Telegram: Bot API client, chat linking, inbox, bot, notifier | `packages/telegram/src/` |
| Webhook, link codes, access tokens, request API | `apps/api/src/routes/remote-apply.ts`, `apps/api/src/http/api-token-scopes.ts` |
| Personal access tokens | `packages/identity/src/api-token-service.ts` |
| MCP server (stdio) | `apps/mcp/src/` (`pnpm mcp`) |
| Worker loops (updates in, requests forward, notifications out; long polling in dev) | `apps/worker/src/main.ts` |
| Account page sections (Telegram, Access tokens) | `apps/api/src/pages/account.ts` |

## 2. States

`RECEIVED → EXTRACTING → FILLING → REVIEW → SUBMITTING → SUBMITTED | SUBMISSION_UNKNOWN`, with exits to
`NEEDS_YOU` (profile missing, sign-in wall, verification check, required field you must answer, plan limit, "not
submitted: …"), `EMAIL_APPLY`, `SKIPPED` and `FAILED` (nothing was submitted). Every transition is a conditional
UPDATE on the expected state, so two taps, two workers or a retried webhook cannot run a step twice.

A request that has not reached review after 2 hours is closed as `FAILED`. A submit in progress is never cut short.

## 3. Which portals

Every public form can be filled, and every public form can be submitted **after you approve the review**. What
differs is how much JobPilot knows about the site. Adapters live in one table: `packages/browser-prefill/src/ats-portals.ts`.

| Portal | Adapter | Form link | URL shape from |
|---|---|---|---|
| Greenhouse | `greenhouse-rehearsal` | posting page | vendor docs |
| Lever (US and EU) | `lever-rehearsal` | `…/apply` | vendor docs |
| Ashby | `ashby-rehearsal` | `…/application` | vendor docs |
| Workable | `workable-rehearsal` | `…/j/<code>/apply/` | public postings |
| SmartRecruiters | `smartrecruiters-rehearsal` | posting `?oga=true`, or the one-click form link | public postings |
| Recruitee | `recruitee-rehearsal` | `<company>.recruitee.com/o/<offer>/c/new` | public postings |
| Teamtailor | `teamtailor-rehearsal` | `<company>.teamtailor.com/jobs/<id-title>/applications/new` | vendor docs |
| BambooHR | `bamboohr-rehearsal` | `<company>.bamboohr.com/careers/<id>` (form on the page) | public postings |
| Breezy HR | `breezy-rehearsal` | `<company>.breezy.hr/p/<id-title>/apply` | public postings |
| JazzHR | `jazzhr-rehearsal` | `<company>.applytojob.com/apply/<code>/<title>` (form on the page) | public postings |
| Personio | `personio-rehearsal` | `<company>.jobs.personio.de/job/<id>/apply` | live posting, 2026-12-13 |
| Jobvite | `jobvite-rehearsal` | `jobs.jobvite.com/<company>/job/<id>/apply` | public postings |
| Any other public HTTPS form (company sites, Rippling, Pinpoint, …) | `generic-rehearsal` | the link you send | — |
| LinkedIn, Indeed, Glassdoor, Workday, iCIMS, Taleo, SuccessFactors | none | the extension, in your own Chrome | — |

### Submit after approval, per kind of site

| | Known portal | Any other public form (`generic-rehearsal`) |
|---|---|---|
| Operator switch | `JOBPILOT_AUTOPILOT_SUBMIT=true` and the adapter in `JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS` | same, with `generic-rehearsal` listed |
| Autopilot (no review) | allowed in Autonomous mode | **never** |
| Approved submit | yes: fresh fill must match the review | yes: same, plus strict rules below |
| Button rules | one visible Submit/Apply button in the filled form | also: no Next/Continue button, no "Step 1 of 3", no password field, the page must still be public |
| Confirmation | new confirmation wording, a confirmation path, or the portal's own signal | new confirmation wording or a confirmation path |
| Unsure outcome | "Not confirmed: check your email", never retried | same |

"New" wording matters: many postings already say "thank you for your interest" before you apply. JobPilot reads the
page text before the click and only counts confirmation wording that was not there before.

### Before listing a portal for submit

Run one fill and one submit against a posting you control (or an employer who agreed), check that the form link opens
the real form and that the confirmation page is recognised, then add the adapter to
`JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS`. Adapters whose URL shape comes from public postings (table above) need this most.
Workday, iCIMS, Taleo and SuccessFactors are not on this path: they need the user's own sign-in, so the extension fills
them in the user's Chrome and the user submits.

### Live check of filling, 2026-12-13 (made-up applicant, nothing submitted)

| Source | Result |
|---|---|
| Greenhouse, Lever, Ashby, Workable, Recruitee, Personio, Breezy, Teamtailor, JazzHR | form reached, details and choices filled and read back, Submit button recognised |
| Arbeitnow | follows the link to the employer's form |
| Jobvite | stops: the employer's privacy terms come before the form, and accepting them is the applicant's decision |
| SmartRecruiters, BambooHR, Himalayas, Jobicy | stops: the site shows a bot check. The extension fills these in the user's own Chrome |

Pressing Submit was tested only on JobPilot's own test pages, never on an employer's site. A portal can also show a bot
check after Submit; the run then says the application was probably not sent.

### Finding jobs on these portals

The collector reads Greenhouse, Lever, Ashby and **SmartRecruiters** company boards through their documented public
APIs (`pnpm collect`; find a company's board with `python -m jobpilot_collector.collect_all --discover <names>`).
SmartRecruiters' list API has no description, so those jobs match on title, function and location. Personio boards
are read from their documented XML feed. Breezy, BambooHR and Recruitee boards are read from the JSON behind their
careers pages; that JSON is undocumented (Recruitee's help says it needs a token), and the operator switched these
on, 2026-12-13, having accepted the legal basis.

### Live check of form links (2026-12-13, read-only, nothing filled or sent)

| Portal | Live posting checked | Result |
|---|---|---|
| Workable | `apply.workable.com/j/<code>/apply` (from Workable's widget API) | form path confirmed |
| Recruitee | `techpartnerships.recruitee.com/o/<slug>/c/new` | form: name, email, phone, CV, questions; button "Send" |
| Personio | `chrono24.jobs.personio.de/job/2707585/apply` | form: name, email, phone, salary, work permit, CV; button "Submit Application". **Fixed**: the adapter used the posting page, which only links to the form. |
| JazzHR | `intellipro.applytojob.com/apply/<code>/<title>` | form on the posting page; button "Submit Application" |
| Breezy HR | `bold.breezy.hr/p/<id-title>` | the "Apply to position" link is `/apply`, as the adapter builds; the form is drawn by JavaScript |
| Jobvite | `jobs.jobvite.com/<company>/job/<id>` | the Apply link is `/apply`, as the adapter builds; the form is drawn by JavaScript |
| SmartRecruiters | `jobs.smartrecruiters.com/smartrecruiters/<id>` | posting had expired; the page loads `/oneclick-ui`. Not yet confirmed on an open posting. |
| Teamtailor, BambooHR | | pages are drawn by JavaScript; not readable without a browser |

The JavaScript-drawn ones need a real browser: run `pnpm eval:forms --from-db 24` on your machine (made-up applicant,
never clicks Next or Submit).

## 3a. Smart navigation (posting page → form → every page of the form)

`packages/browser-prefill/src/stagehand-navigate.ts`, on by default (`JOBPILOT_PREFILL_NAVIGATION=false` turns it off).

- **Posting page → form.** When the opened page has no form, JobPilot looks for the way in: exactly one Apply link
  ("Apply", "Apply now", "Apply for this job"…) is *loaded* (no click); otherwise exactly one Apply/"I'm interested"
  button that is not a form's submit button is clicked. The address it lands on is checked again: it must be a portal
  JobPilot fills (a company page linking to Greenhouse becomes a Greenhouse fill), and never LinkedIn, Workday & co.
- **Multi-page forms.** After a page is filled and nothing required is left for the user, JobPilot clicks the page's
  single Next/Continue button (never one whose text says submit, send, finish, complete or confirm), waits for the
  next set of fields and fills them. Up to 6 pages. The review lists later fields as "Step 2: …".
- **What protects you.** Before any navigation click, JobPilot cancels native form submission and refuses everything
  the page's own code tries to send (`NETWORK_HOLD_SCRIPT`, installed before the page's scripts run). If the page tried,
  the walk stops, the rest is yours, and the fill cannot be approved. As a last check, a confirmation that still appears
  is reported as "may have sent your application": never as "nothing was submitted", never retried.
- **Every page is in the picture.** The review's screenshot stacks all pages. Without a complete picture there is
  nothing to approve.
- **Submit after walking.** The approved submit run walks the same pages, must produce the same fingerprint over all of
  them, and clicks the last page's submit button.

## 3b. Questions on the form (AI answers)

With `JOBPILOT_PREFILL_AI_DRAFTS=true` and a model (`JOBPILOT_LLM_*`), open questions that no fact, saved answer or
approved material covers ("Why do you want to work here?") get an answer drafted from the user's confirmed facts; an
answer that cites no fact is dropped. Sensitive questions (salary, visa, demographics…) are never drafted.

- The review shows every AI answer in full (Telegram, the application's page, MCP `get_application`). When they do not fit in one Telegram message, or the screenshot is off or refused, the card links to JobPilot instead of offering Submit. Tapping **Submit** approves those
  answers; the submit run fills the same text from the approved answers, and the fingerprint (which hashes what is
  typed, not where it came from) must match.
- A fill whose AI answers cannot be shown (for example an older run) is not approvable from a chat.
- **Automatic submit** (Autonomous mode) never sends unread AI answers unless the operator sets
  `JOBPILOT_AUTOPILOT_SUBMIT_AI_ANSWERS=true`; the terms and privacy policy then say so.

## 3d. Sites JobPilot has never seen

Any public HTTPS page that is not a known portal goes to the generic adapter, which reads the page the way a person
would. What it does on an unfamiliar site:

- **Embedded portal forms.** Many company careers pages show a Greenhouse (or other portal) form in an iframe. When the
  page holds exactly one such frame and that portal is switched on, JobPilot opens the portal's own form page and fills
  it as that portal (its adapter, its submit rules). The page's own inputs (a job search box) are not touched.
  How each portal does it (checked against the vendors' docs, 2026-12-14):

  | Portal | On a company's own page | What JobPilot does |
  |---|---|---|
  | Greenhouse | iframe `/embed/job_app?for=<board>&token=<id>`, or the job-board script plus `?gh_jid=<id>` | opens the board's form page |
  | Ashby | script draws an iframe `jobs.ashbyhq.com/<org>/<job>?embed=js`; the job is `?ashby_jid=` or `data-jid` | opens `/<org>/<job>/application` |
  | Lever | no iframe: the embed lists jobs that link to `jobs.lever.co` | follows the single Apply link (3a) |
  | Workable | the widget lists jobs that link to `apply.workable.com` | follows the single Apply link (3a) |

  Greenhouse and Ashby draw their frame from a script, which can be slow or blocked; the job is then read from the
  page address and the embed script's address instead. Every built address is re-checked before it is opened, so a
  job id the page makes up is refused. Not handled: a Workable custom domain (Workable's page on the company's own
  address) is filled as an unknown site.
- **Captions without `<label>`.** A field captioned by a nearby `<div>` or `<span>` gets that text as its label: the
  closest text before it, stopping at another field so one field never takes another's caption.
- **Questions on choices.** Radio buttons and checkboxes show their question ("Will you need visa sponsorship?: Yes").
  They are still never ticked: those answers are yours.
- **Typeahead fields** (location, school, country pickers). After typing, JobPilot picks an option only if exactly one
  option reads the same as the value, or the list shows a single option containing it. Otherwise the field is left for
  you, and the typed text does not count as an answer.
- **Apply links and buttons, multi-page forms**: section 3a. **Field mapping by AI** (optional): docs/features/ai-form-fill.md.

Still not handled, and left for you: forms inside an iframe from an unknown host, closed shadow DOM, drag-and-drop-only
uploads, sign-in walls and verification checks.

## 3c. Checking it on live postings (your machine)

This repository's CI and the cloud sandbox cannot reach job sites, so the live check runs on your computer:

```bash
sudo dnf install chromium                      # once
export JOBPILOT_CHROME_PATH=/usr/bin/chromium-browser
pnpm collect                                    # fetch current postings from all enabled sources
pnpm eval:forms --every-portal                  # live check: 2 postings per portal, a PASS/FAIL line for each portal
pnpm eval:forms --from-db 24                    # 24 recent postings across every portal; made-up applicant; never submits
pnpm eval:forms --urls my-links.txt --generic   # your own list, including company career pages
```

`--every-portal` ends with a **Portal check** table (also at the top of `report.md`), one line per portal:

| Verdict | Meaning |
|---|---|
| PASS | a form was reached, the email field was filled and read back, and no filled value failed to stick |
| FAIL | says what to fix: no form found, email not filled, values that did not stick, fields without a readable label |
| STOPPED | every form stopped at a verification check or a sign-in, which JobPilot hands to you by design |
| NOT TESTED | no collected posting on that portal: add one to a `--urls` file |

Send the table (and `report.md` if anything fails) back and each FAIL becomes a fix and a fixture test.

`eval:forms` follows Apply links but never clicks Next with the made-up applicant. Its report lists, per posting,
which fields were filled and checked, what was blocked (sign-in, verification checks) and a screenshot. Then the first
real application: link Telegram, send a job you actually want, read the review, tap **Submit**.

## 4. Telegram

### Setup (free)

1. Telegram → @BotFather → `/newbot`. Copy the token and the username.
2. `.env`: `JOBPILOT_TELEGRAM_BOT_TOKEN=…`, `JOBPILOT_TELEGRAM_BOT_USERNAME=…`.
3. **Local (Fedora), no public URL:** leave `JOBPILOT_TELEGRAM_MODE` empty (polling outside production) and run
   `pnpm dev` and `pnpm dev:worker`. The worker long-polls Telegram.
4. **Production:** `JOBPILOT_TELEGRAM_WEBHOOK_SECRET=$(openssl rand -hex 32)`, an https `APP_ORIGIN`, then
   `pnpm telegram:webhook set` (and `pnpm telegram:webhook info` to check). Caddy already proxies `/api/*`.
5. Sign in to JobPilot → `/account/connections` → **Link Telegram** → open the bot link (or send `/link CODE`).

To fill forms, the operator also lists adapters in `JOBPILOT_PREFILL_ADAPTERS`. To submit after approval:
`JOBPILOT_AUTOPILOT_SUBMIT=true` and the portals in `JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS`.

### Commands

| Message | What happens |
|---|---|
| a job link (up to 3 per message) | fill for review |
| `/status` | your last 5 requests |
| `/screenshots on` / `off` | picture of the filled form in reviews, or a link to see it in JobPilot |
| `/unlink` | this chat stops receiving anything |
| `/help`, `/start`, `/link CODE` | help and linking |
| **✅ Submit** / **❌ Skip** buttons | approve the reviewed fill / drop it |

### Security and privacy

- **Linking:** one-time 10-character codes, hashed (SHA-256), 10 minutes, single use, at most 5 open. Only private
  chats. A chat belongs to one account and an account to one chat. The sender's Telegram user id must match the one
  that linked. Suspended accounts are not served; suspending the account or resetting its password removes the link.
- **Webhook:** `X-Telegram-Bot-Api-Secret-Token` is compared in constant time; updates are only stored (inbox keyed by
  `update_id`, so retries are stored once) and handled by the worker. Handled payloads are cleared at once and the
  rows deleted after a day.
- **Messages are plain text** (no Markdown/HTML), so job titles cannot inject links or formatting.
- **What Telegram sees:** the links you send, our replies, field labels, and (unless `/screenshots off`) a screenshot
  of the filled form with your details. Bot chats are not end-to-end encrypted. The privacy policy lists Telegram as a
  processor when the bot is configured.
- The bot token never appears in logs or errors (it is part of the request URL, so errors carry only the method name).

## 5. MCP server

An MCP server lets an AI assistant use JobPilot as a tool. It runs **on your computer**, started by the assistant,
and calls your JobPilot server with a personal access token.

### Tools

| Tool | What it does | Scope |
|---|---|---|
| `search_jobs` | search collected jobs | `jobs:read` |
| `apply_to_job` | send a link for a fill (never submits) | `applications:write` |
| `get_application` | state, fill summary, what needs you, email draft; optional screenshot | `applications:read` |
| `list_applications` | recent requests | `applications:read` |
| `skip_application` | drop a request | `applications:write` |

### Setup on Fedora (Claude Desktop, Claude Code, Cursor)

1. `/account/connections` → **Access tokens** → **Create a token** → name it, tick what it may do → **Create token**. Copy it (shown once).
2. Claude Code: `claude mcp add jobpilot --env JOBPILOT_URL=https://your-jobpilot --env JOBPILOT_TOKEN=jp_pat_… -- node --experimental-strip-types --no-warnings /path/to/jobpilot/apps/mcp/src/main.ts`
3. Claude Desktop (`~/.config/Claude/claude_desktop_config.json`) or Cursor (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "jobpilot": {
  "command": "node",
  "args": ["--experimental-strip-types", "--no-warnings", "/home/you/jobpilot/apps/mcp/src/main.ts"],
  "env": { "JOBPILOT_URL": "https://your-jobpilot", "JOBPILOT_TOKEN": "jp_pat_…" } } } }
```

With Gmail also connected to the assistant, "apply to this job" on an email posting becomes: `get_application`
returns the draft, the assistant creates it in your Gmail, you attach the CV and send.

### Assistants cannot submit

JobPilot cannot tell whether an assistant really asked you, so approving is refused for every access token. The
assistant gives you the address of the application's page; you check the picture and press **Submit this application**
there. `/automation/agents` → *AI assistants* switches all of them off at once ([agents.md](agents.md)); admins
can block them per user or for the server.

### Personal access tokens

`jp_pat_` + 32 random bytes; SHA-256 stored; shown once; 1-365 days (default 90); at most 10 active; revocable on
`/account`; revoked by a password reset and by suspension. A token is refused when sent with a browser `Origin`, is
rate-limited (120 requests/minute), and reaches **only** the routes in `apps/api/src/http/api-token-scopes.ts`: job
search and the request API. Profile, CVs, account, billing, tokens and Telegram settings stay session-only.

### Why not the official MCP SDK

`@modelcontextprotocol/sdk` (MIT) is the right choice for resources, prompts, sampling or the Streamable HTTP
transport, but it brings express, hono, cors and others for what is three JSON-RPC methods here. The server follows
the spec directly (protocol 2025-06-18, also 2025-03-26 and 2024-11-05) and is tested against it, including a real
client process. Move to the SDK when a remote (HTTP + OAuth) MCP server is needed for claude.ai connectors.

## 6. Limits

- 20 links per user per rolling hour, across channels; the same open link is not filled twice.
- The plan's monthly form-fill limit applies to fills. An approved submit run is counted too but never blocked by the limit, so a reviewed application is not stranded.
- Fills run on the worker's browser lanes (`JOBPILOT_PREFILL_CONCURRENCY`), fairly shared between users.

## 7. Trade-offs

- **Two fills per submit** instead of keeping a browser open: costs one more Chrome run, gains restarts, memory and
  a check that nothing changed (ADR-0003).
- **Thin Bot API client instead of grammY/Telegraf:** seven methods, one durable inbox, no framework; move to grammY if
  the bot needs conversations, menus or payments.
- **Gmail drafts, not sends:** sending from your Gmail would need a stored OAuth refresh token for a restricted scope,
  which breaks the "no external logins" rule and needs Google's security assessment. A one-tap draft keeps the rule.
- **Screenshots in Telegram:** convenient review vs your details on Telegram's servers; on by default with a clear
  notice, one command to turn off.

## 8. Tests

`pnpm test:remote-apply` runs `tests/remote-apply.test.ts` (lifecycle, approved submit, fingerprint, email, Workable),
`tests/telegram.test.ts` (linking, bot, buttons, inbox, notifier, client, config), `tests/mcp-server.test.ts`
(protocol, tools, client, end-to-end with a real API and MCP process) and `tests/remote-apply-api.integration.test.ts`
(tokens, scopes, webhook). `tests/tenant-isolation.integration.test.ts` covers the new id routes.

`tests/unfamiliar-sites.browser.integration.test.ts` (real Chrome) covers div captions, radio questions, typeaheads
(one match chosen, two matches left for you) and a careers page embedding Greenhouse. `tests/fill-accuracy.test.ts`
covers the Portal check verdicts.

Not verified: a live Telegram bot and live Workable forms (no real postings or bot token in CI). Capture Workable's
confirmation page before listing `workable-rehearsal` for submit.
