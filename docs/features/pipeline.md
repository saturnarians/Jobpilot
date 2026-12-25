# Hands-off pipeline

The pipeline moves good matches forward while you're away, and stops where you need to decide:

```
saved search ──score──▶ QUEUED ──auto-prepare──▶ PREPARING ──page read──▶ READY ──auto-fill──▶ form filled ──auto-submit──▶ submitted
                         (≥ your minimum)          (job page read)                                               (opt-in, ADR-0004)
```

Without auto-submit you review every application and submit it yourself. With it, JobPilot presses Submit when every [autopilot gate](autopilot.md#2-submit-gates-all-must-pass-else-the-run-stays-a-rehearsal) passes; otherwise the form is filled and waits for you ([ADR-0004](../adr/0004-pipeline-auto-submit.md)).

## Turning it on

Each step is **off** for every saved search until you turn it on (Find jobs → Saved searches → *Automate*):

| Step | What it does | You agree to (stored with time and version `pipeline-1`) |
|---|---|---|
| **Prepare matches automatically** | Reads the public job page of each queued job, best score first. | "I agree that JobPilot may automatically retrieve and extract the public job pages of jobs this search adds to my queue, for my review." |
| **Also fill supported forms** | Runs a form-fill rehearsal in a server-side Chrome with the facts in the profile you choose, then waits for you. | "I agree that JobPilot may automatically fill, but never submit, supported application forms for these jobs with the confirmed facts in the profile I chose." |

| **Also submit them for me** | Asks for a submit run in place of a fill. Needs "Let JobPilot submit for me" (Autonomous mode), and the site allowed on this server (`JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS`). | "I agree that JobPilot may submit those filled forms for me, without showing them to me first, when every required field is filled and checked, up to the daily limit. Forms that need my input still wait for me." (version `pipeline-2`) |

- Filling needs preparing on, and a candidate profile you own. Submitting needs filling on.
- Auto-submit only sends jobs that are clearly open where you look ([location matching](location-matching.md)); a job whose location is not confirmed is filled and waits for you.
- Turning preparing off also turns filling and submitting off and clears their consents; turning filling off turns submitting off.
- Pausing or deleting the search stops both.
- A profile you already picked for a job is kept; the search's profile is only used when none was chosen.
- Sensitive and EEO questions are always left for you, as in every other fill.

Form filling covers the portals the server has enabled (`JOBPILOT_PREFILL_ADAPTERS`): Greenhouse, Lever, Ashby, and, when the operator opts in, any public HTTPS form ([AI form filling](ai-form-fill.md)). Other jobs stop at **Ready**, and you apply by hand or with the extension.

## Limits

| Setting | Default | Notes |
|---|---|---|
| `JOBPILOT_AUTO_PREPARE_PER_USER_PER_DAY` | 20 | Shared with bulk *Prepare selected*. A single *Prepare* click is not capped, only rate-limited. |
| `JOBPILOT_AUTO_FILL_PER_USER_PER_DAY` | 10 | Also bound by the plan's monthly form fills. At the plan limit the pipeline pauses fills; it does not fail them. |
| `JOBPILOT_AUTO_SUBMIT_PER_USER_PER_DAY` | 10 | Submit runs JobPilot starts itself; past it, forms are filled and wait for you. Approved submits after a review do not count. |
| `JOBPILOT_WORKER_CONCURRENCY` | 2 | Job pages read at once. Light and network-bound. |
| `JOBPILOT_SCORING_CONCURRENCY` | 4 (1 with Ollama or llama.cpp) | Users scored at once. Each lane mostly waits for AI answers. |
| `JOBPILOT_PREFILL_CONCURRENCY` | 1 | Chrome browsers at once, about 300–500 MB of RAM each. `pnpm doctor` warns when the machine is too small. |

Days are UTC. Users take turns for page readers and browsers, so one user's batch of 50 cannot hold up everyone else. A slow AI answer delays only the user it is for, and a user whose scoring fails is retried after 5 minutes while the others continue.

## Worker

The worker runs continuously (`pnpm worker`, or the `worker` service in production). Each loop has its own job:

- N page readers.
- A browser pool.
- N scoring lanes, one user each.
- A scheduler that advances opted-in queues. It never waits for AI, a web page or a browser.

`pnpm worker --once` runs through the steps once and exits:

1. Score each due user.
2. Prepare their queued jobs.
3. Read the job pages.
4. Request form fills.
5. Run the browsers.

It's useful for a cron job on a small machine, or for watching one pass locally on Fedora:

```bash
JOBPILOT_PREFILL_HEADFUL=true pnpm worker --once   # watch Chrome fill each form
```

Failures stay with the job they belong to:

- A refused URL marks only that job **FAILED**.
- An unsupported form is marked once and never retried.
- A provider outage stops AI scoring for that pass only.

## Bulk actions

The queue page (`/queue`) has checkboxes and **Prepare / Approve / Dismiss selected**. You can select up to 50 jobs, and each job reports its own result: over the daily limit, not ready yet, and so on.

```
POST /api/v1/queue/bulk   {action: "prepare" | "approve" | "dismiss", jobIds: [...], consent?}
```

*Prepare* needs the same consent as a single Prepare. *Approve* only applies to jobs that are **Ready**.

## API

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v1/pipeline` | Consent text and version, daily caps, today's usage, the portals this server can fill. |
| PUT | `/api/v1/saved-searches/:id/automation` | `{autoPrepare?, autoFill?, candidateProfileId?, consent: {version, prepare?: true, fill?: true}}`. The consent is needed only for a step being turned on. |
| POST | `/api/v1/queue/bulk` | See above. Rate-limited to 10 per minute. |

## Operators

```bash
pnpm admin pipeline run ada@example.com   # advance Ada's opted-in queue now (audited); the worker does the rest
pnpm doctor                               # caps, lanes, and a memory check for the browser pool
```
