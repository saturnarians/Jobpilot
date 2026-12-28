# Testing

```bash
pnpm test            # every TypeScript test (unit, integration, browser)
pnpm test:collector  # the Python collector
pnpm test:all        # both, plus the brain service
pnpm test:journey    # the full-journey test only (below)
```

On Fedora, browser tests use Google Chrome or Chromium if installed (`sudo dnf install chromium`), or set
`JOBPILOT_CHROME_PATH`. Without one, they are skipped, not failed.

## The full-journey test

`tests/full-journey.browser.integration.test.ts` runs the whole job hunt, start to finish, the way a server does,
against a fake employer on this machine (`tests/support/journey-site.ts`). No request leaves the machine and no real
company is involved. It takes about 10 seconds.

```mermaid
flowchart LR
  F[Fake employer<br/>feed, job pages,<br/>Lever-style forms] --> C[Real Python collector]
  C --> M[Matching and scoring]
  M --> Q[User's queue]
  Q --> E[Job-page extraction]
  E --> T[Tailored CV and cover letter]
  T --> B[Real Chrome fills the form]
  B --> S{Submit?}
  S -->|with the user| A[Waits; sent only when approved]
  S -->|Autopilot| P[Sent if clearly open to the user]
```

It runs twice:

| Run | What must happen |
|---|---|
| **With the user** | Both matches are filled and wait. Nothing is sent. The user approves one; exactly that application arrives, once, confirmed by the thank-you page. Approving again is refused. |
| **Autopilot** | "Remote - Nigeria" is sent without asking, once. Plain "Remote" (from which country?) is filled and waits. A second worker pass sends nothing more. |

In both, the US-only job (the user lives in Nigeria) and the pastry job (wrong kind of work) are never matched.

**What it checks at each handover**, which no single-step test can:

- the collector saved every posting with its real apply link;
- the jobs prepared are the matched ones, from the collector's links, and the page read is that job's page;
- the form filled is that posting's Lever form, with name, email and phone from the resume, the tailored CV attached
  and a cover letter for this job and employer;
- what the employer received: one application per job, to the right job, never twice.

**How it stays real**

- Postings use real-looking `https://jobs.lever.co/...` links, so every Lever rule (form address, confirmation
  page, Autopilot's list of recognised sites) runs unchanged. Real Chrome is pointed at the local copy of each
  page and reports the public address back (`redirectingSession`).
- The collector runs as its own process with its own code, through its test option for a feed on this machine
  (`JOBPILOT_ALLOW_LOOPBACK_HTTP=1`).
- Services are built the way the worker builds them. The only test hook in app code is an optional
  `createPrefillRuntime(store, env, { openSession, isPublicUrl })`; production passes nothing.
- No AI key: matching uses word scores and the CV and letter use the rules-only tailoring, which is what a server
  without a model runs. The AI paths have their own tests and `pnpm eval:drafts`.

**Proof it catches breaks.** Removing Autopilot's "clearly open to the user" check, or serving another job's page,
each makes it fail.

**Found and fixed by this test.** The rules-only cover letter repeated "As Backend Engineer at Example Labs" when
the two strongest points came from the same job; it now names the role once.
