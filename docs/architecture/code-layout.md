# Code layout and naming

## Apps (processes)

| Folder | Process | Contains |
|---|---|---|
| `apps/admin-cli/src/main.ts` | Operator CLI (`pnpm admin`) | Users, roles, suspension, plan overrides, export/delete, audit; direct database access (docs/operations/admin-cli.md) |
| `apps/api/src/server.ts` | HTTP entry point (~140 lines) | Request setup, CORS, CSRF, authentication, then route modules in order |
| `apps/api/src/composition.ts` | — | The API's composition root: every service is constructed once here |
| `apps/api/src/routes/` | — | One file per feature (`auth`, `instant-apply`, `profile`, `resume`, `billing`, `prefill`, …). Each exports functions that take a context and return `NEXT` when a request is not theirs |
| `apps/api/src/routes/context.ts` | — | `PublicContext`, `SessionContext`, `AuthedContext`, `NEXT` |
| `apps/api/src/pages/{dashboard,queue,applications,form-fills,automation}.ts` | — | The dashboard pages (docs/features/dashboard.md); shared markup in `list.ts`, shared browser code in `app.client.ts` |
| `apps/api/src/pages/jobs.ts` | — | `/jobs`: matched jobs, all jobs and saved searches, with the chosen job beside the list; browser code in `jobs.client.ts` |
| `services/collector/sources/registry.json` | — | The 325 job sources and each provider's terms (docs/features/job-sources.md) |
| `services/collector/jobpilot_collector/providers.py` | — | Official job APIs → canonical job records |
| `apps/api/src/application/dashboard.ts` | — | Read-only aggregate behind `/api/v1/dashboard`; composes services, owns no tables |
| `packages/theme/` | — | Design tokens, page CSS and Tailwind entries (docs/features/theme.md); served by `apps/api/src/http/theme-assets.ts` |
| `apps/api/src/routes/guards.ts` | — | `requireRole`, `requireAdmin`: authorization checks shared by route modules |
| `apps/api/src/http/` | — | HTTP primitives (`http.ts`: send, cookies, body parsing, rate limit, origin check) and `errors.ts` (domain error → status) |
| `apps/api/src/application/` | — | Use-case helpers used by several routes (drafting with model-or-template, plan limits, material saving, account emails) |
| `apps/api/src/pages/` | — | Server-rendered pages; `layout.ts` holds the shell, nonce and escaping. Pages never import services: they call the API from the browser. A `*.client.ts` file is a page's browser script, type-checked and put inline by `clientScript()`; it may only use `import type` |
| `apps/worker/` | Background worker | Instant Apply extraction and prefill rehearsals |
| `services/brain/` | Python, started per task by `packages/brain/src/run-python.ts` | Reads CVs and job pages. Input on stdin, one JSON object on stdout; no database, keys or settings. TypeScript keeps sign-in, storage and the database |
| `apps/extension/` | Chrome extension (MV3) | Fills forms in the user's own tab |
| `apps/mcp/src/main.ts` | MCP server (`pnpm mcp`), runs on the user's computer | stdio JSON-RPC; calls the API with a personal access token (docs/features/remote-apply.md) |

## Packages (domain modules)

Each package is one bounded context with its own `src/`: `identity`, `candidate-profiles`, `resume`, `application-answers`, `matching`, `generation`, `documents`, `instant-apply`, `browser-prefill`, `applications`, `outcomes`, `execution`, `automation`, `billing`, `account`, `storage`, `security`, `persistence`, `extraction`, `contracts`, `remote-apply` (job links from chat apps and AI clients), `telegram` (bot, linking, inbox), `step-chooser` (the user's own AI picks the next button).

`packages/composition` holds wiring shared by more than one app (the prefill rehearsal service and remote apply, used by the API and the worker).

## Rules (enforced by `tests/architecture-boundaries.test.ts`)

1. Packages never import from `apps/`.
2. API code never touches database drivers or raw SQL APIs; it goes through `ApiPersistence` or a package service.
3. Routes never construct services; they import them from `composition.ts`.
4. Pages never import packages or the composition root.

## Naming

- Files: kebab-case, named for what they hold (`resume-service.ts`, `stagehand-session.ts`). Feature route files are nouns (`routes/billing.ts`).
- Classes: `XService` for use cases, `XError` with a `code` for expected failures, ports as interfaces (`BrowserSession`, `TextGenerationPort`, `PaystackClient`).
- Migrations: `NNN_description.sql`, numbered in merge order; never reuse a number.

## Known overlap to resolve later

`automation` (adapter registry, settings), `execution` (execution mode and consents) and `browser-prefill` (rehearsal and submit) all touch "how an application is carried out". They are kept separate for now because their data and tests are separate; merge them into one `execution` context when the submit path leaves the flags.
