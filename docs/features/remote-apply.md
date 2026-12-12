# Remote apply: Telegram bot and MCP server

**Status:** Implemented on `feat/telegram-mcp-remote-apply`. Off until configured: the bot needs a token from
@BotFather, the MCP server needs a personal access token, and submitting needs the autopilot submit switches.
**Decisions:** ADR-0001, ADR-0002, [ADR-0003 (approved submit)](../adr/0003-approved-submit-from-review.md),
[data boundaries](../architecture/data-boundaries.md).

## 1. What it does

Send a job link from Telegram, or ask an AI assistant (Claude Desktop, Claude Code, Cursor…) to apply. JobPilot:

1. reads the job page (Instant Apply extraction),
2. fills a server-side copy of the public application form with your confirmed facts and CV (prefill rehearsal),
3. sends you the review: which fields it filled and checked, what still needs you, and a screenshot,
4. submits **only when you tap Submit** (or tell the assistant to), and only if a fresh fill matches what you reviewed,
5. reports the outcome: submitted (confirmation page seen), not confirmed (check your email), or what needs you.

Postings that ask for applications by email get a ready draft (to, subject, body) with an **Open in Gmail** button.
You attach your CV and send it yourself: JobPilot never holds your Gmail login or token.

| Piece | Where |
|---|---|
| Request lifecycle shared by every channel | `packages/remote-apply/src/remote-apply-service.ts` (migration 032) |
| Email applications (address detection, Gmail compose link) | `packages/remote-apply/src/email-apply.ts` |
| Approved submit (plan fingerprint) | `packages/browser-prefill/src/prefill-rehearsal.ts`, `prefill-service.ts` (migration 031) |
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

| Portal | Adapter | Fill | Submit after approval |
|---|---|---|---|
| Greenhouse | `greenhouse-rehearsal` | yes | when listed in `JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS` |
| Lever | `lever-rehearsal` | yes | same |
| Ashby | `ashby-rehearsal` | yes | same |
| Workable (`apply.workable.com/[account/]j/<code>`) | `workable-rehearsal` (new) | yes | same, after capturing its confirmation page |
| Any other public HTTPS form (SmartRecruiters, BambooHR, Recruitee, Teamtailor, company sites…) | `generic-rehearsal` | yes, AI-assisted | **never** (unknown confirmation pages) |
| LinkedIn, Indeed, Glassdoor, Workday and other sign-in portals | none | no: "open it in your Chrome and use the extension" | no |

## 4. Telegram

### Setup (free)

1. Telegram → @BotFather → `/newbot`. Copy the token and the username.
2. `.env`: `JOBPILOT_TELEGRAM_BOT_TOKEN=…`, `JOBPILOT_TELEGRAM_BOT_USERNAME=…`.
3. **Local (Fedora), no public URL:** leave `JOBPILOT_TELEGRAM_MODE` empty (polling outside production) and run
   `pnpm dev` and `pnpm dev:worker`. The worker long-polls Telegram.
4. **Production:** `JOBPILOT_TELEGRAM_WEBHOOK_SECRET=$(openssl rand -hex 32)`, an https `APP_ORIGIN`, then
   `pnpm telegram:webhook set` (and `pnpm telegram:webhook info` to check). Caddy already proxies `/api/*`.
5. Sign in to JobPilot → `/account` → **Link Telegram** → open the bot link (or send `/link CODE`).

To fill forms, the operator also lists adapters in `JOBPILOT_PREFILL_ADAPTERS`. To submit after approval:
`JOBPILOT_AUTOPILOT_SUBMIT=true` and the portals in `JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS`.

### Commands

| Message | What happens |
|---|---|
| a job link (up to 3 per message) | fill for review |
| `/status` | your last 5 requests |
| `/screenshots on` / `off` | picture of the filled form in reviews, or a field list only |
| `/unlink` | this chat stops receiving anything |
| `/help`, `/start`, `/link CODE` | help and linking |
| **✅ Submit** / **❌ Skip** buttons | approve the reviewed fill / drop it |

### Security and privacy

- **Linking:** one-time 10-character codes, hashed (SHA-256), 10 minutes, single use, at most 5 open. Only private
  chats. A chat belongs to one account and an account to one chat. The sender's Telegram user id must match the one
  that linked. Suspended accounts are not served; suspending removes the link.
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
| `approve_submission` | submit a reviewed fill (destructive; only after the user said yes) | `applications:write` |
| `skip_application` | drop a request | `applications:write` |

### Setup on Fedora (Claude Desktop, Claude Code, Cursor)

1. `/account` → **Access tokens** → name it, tick what it may do → **Create token**. Copy it (shown once).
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

Not verified: a live Telegram bot and live Workable forms (no real postings or bot token in CI). Capture Workable's
confirmation page before listing `workable-rehearsal` for submit.
