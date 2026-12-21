# ADR-0004: Automatic submit from the hands-off pipeline

- **Status:** Accepted
- **Date:** 2026-12-21
- **Decision owners:** JobPilot product and engineering
- **Builds on:** ADR-0001 (hybrid, human-supervised execution), ADR-0003 (approved submit), `docs/features/autopilot.md`, `docs/features/pipeline.md`

## Context

The product goal is an agent that finds matching jobs and applies on its own: find, prepare, fill and submit, with every
step still available by hand. Find, prepare and fill already run on their own (pipeline-1). Submit existed only as a
per-job tick box in the Autonomous mode and as an approved submit after a review. Users who chose Autonomous still had to
open each job.

## Decision

1. A saved search gets a fourth step, **auto-submit** (migration 043). It needs auto-fill on, the Autonomous execution
   mode ("Let JobPilot submit for me"), and its own consent text (`PIPELINE_CONSENT.submit`, version `pipeline-2`), stored
   with the time it was given. Turning filling off turns it off and clears the consent.
2. For those searches the pipeline asks for a `SUBMIT` run in place of a rehearsal. The run passes every existing gate
   (`docs/features/autopilot.md` §2): server flag and the site in `JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS`, Autonomous mode at
   queue and start, nothing left for the user, every required field read back, no CAPTCHA, verification or sign-in wall,
   exactly one submit button, and never a second submit of the same form or after an unknown outcome.
3. When a gate refuses before the run is queued, or the daily cap is reached, the job is **filled for the user** instead,
   as before. Nothing is lost; the user submits it.
4. A daily cap per user, `JOBPILOT_AUTO_SUBMIT_PER_USER_PER_DAY` (default 10), counts submit runs JobPilot started itself.
   Approved submits after a review are the user's and do not count.
5. Sites JobPilot does not recognise (`generic-rehearsal`) are never submitted automatically, unchanged.

## What stays out

- Solving CAPTCHAs or verification checks, and signing in to job-site accounts (`docs/automation-safety.md` §3).
- Retrying a submission whose result is unknown.

## Per-site authorization record

Each site added to `JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS` on a server needs, before it is added: a rehearsal on real public
forms of that site where every gate up to the click passed (exactly one submit button found, nothing left for the user),
and a look at the site's terms for automated applications. Record the date and result here.

| Site | Rehearsal on real forms | Terms checked | Enabled on |
|---|---|---|---|
| (none yet) | | | |

## Consequences

- Users can apply at volume without opening each job. The cap, the per-site record and the off switches (the search, the
  execution mode, `JOBPILOT_AUTOPILOT_SUBMIT`) bound the damage of a bad fill.
- Job sites may flag accounts that apply in bulk; the default cap is deliberately low.
