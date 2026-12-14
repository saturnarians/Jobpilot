# ADR-0003: Approved submit from a reviewed fill

- **Status:** Accepted
- **Date:** 2026-12-12
- **Decision owners:** JobPilot product and engineering
- **Builds on:** ADR-0001 (hybrid, human-supervised execution), ADR-0002 (single instance), `docs/features/autopilot.md`

## Context

Users want to apply from their phone: send a job link from Telegram (or ask an AI assistant over MCP), look at the
filled form, and tap Submit. ADR-0001 defines the **Approval-required** mode for exactly this ("the candidate reviews and
approves before submission"), but until now the only submit path was the autopilot one, which needs the **Autonomous**
mode and has no review step.

The hard part is *what* is approved. A server-side fill is a rehearsal in a throwaway browser; the submit needs a new
browser later (keeping Chrome open while a user decides would cost 300-500 MB per pending review and would not survive
a restart). The second fill must be the same as the one the user looked at, or the approval means nothing.

## Decision

1. A rehearsal records a **plan fingerprint**: a SHA-256 over every field's label, kind, action, status, source and a
   hash of its value (`planFingerprint()` in `prefill-rehearsal.ts`). Values are not stored; for uploads the file name
   is used, since the temporary path changes per run.
2. The user can approve a rehearsal that is `READY_FOR_REVIEW` (every required field filled and read back, nothing left
   for them), less than 24 hours old, the newest run for that job, on the same form URL. Approving queues a `SUBMIT` run
   with `approved_from` and `approved_fingerprint` (migration 034; a CHECK keeps the pair consistent).
3. The submit run re-fills the form and passes every existing autopilot gate. In addition, **it clicks only if its own
   fingerprint equals the approved one.** Any difference (the employer edited the form, a fact or CV changed, a value did
   not stick) stops before the click with "Not submitted: the form or your details changed since you reviewed it".
4. Approved submit is allowed in **Approval-required** (the default) and **Autonomous** modes, never in **Manual**.
5. The operator switches stay the kill switch: `JOBPILOT_AUTOPILOT_SUBMIT=true` and the portal in
   `JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS`.
5a. **Sites without their own adapter** (`generic-rehearsal`, amended 2026-12-12): only an approved submit, never
   autopilot, and only with `generic-rehearsal` in the submit list. Strict button rules apply: one visible
   Submit/Apply/Send button in the form that holds the filled fields, no Next/Continue button, no "Step n of m", no
   password field, and the page must still resolve to a public address right before the click. A confirmation counts
   only when its wording was not on the page before the click, or the page moved to a confirmation path.
6. Forms with AI-drafted answers (amended 2026-12-12): the review shows every AI answer in full; approving the fill
   approves those answers (their SCREENING_ANSWERS material), and the submit run fills the same text from the approved
   answers. The fingerprint hashes what is typed, not its source, so this matches. If the answers cannot be shown, the
   fill is not approvable. Autopilot sends unread AI answers only with `JOBPILOT_AUTOPILOT_SUBMIT_AI_ANSWERS=true`.
6a. Navigation clicks (amended 2026-12-12): following an Apply link or button and clicking Next on multi-page forms is
   allowed in every mode, from stagehand-navigate.ts only, with native form submission cancelled and (amended 2026-12-13) everything the
   page's code tries to send refused; if it tried, the fill cannot be approved. A confirmation that still
   appears after such a click is reported as `SUBMISSION_UNKNOWN`, never hidden. The main browser adapter still has no
   click (tests/browser-prefill.test.ts).
6b. Who approves (amended 2026-12-13): only the signed-in user in JobPilot, or the linked user in Telegram. Never an access
   token: an assistant cannot prove that the user agreed. Nor an admin in support access.
6c. What can be approved (amended 2026-12-13): only a fill with a picture of every page, and in Telegram only when the
   card shows that picture and every AI answer in full.
6d. Choices (amended 2026-12-13, owner's decision): JobPilot may click options, radio buttons, checkboxes and yes/no buttons
   to enter an answer the user gave, including consents, in a review and in a submit run. Never a guess, a general default
   for a box to tick, or an AI answer. Optional questions left blank no longer hold back a submit. The application page
   offers the questions left and the Submit button for every application, not only those sent from Telegram.
7. Outcomes are unchanged: `SUBMITTED` only on a recognised confirmation page, `SUBMISSION_UNKNOWN` otherwise, never
   retried; a process that dies during a submit run records `SUBMISSION_UNKNOWN`.

## Consent

- **Fill:** sending a job link to the linked bot (or `apply_to_job` over MCP) is the user's request to fill that form
  and never submit it. The bot explains this when the chat is linked; the request is recorded with the same
  `PREFILL_REHEARSAL_NO_SUBMIT` scope and 30-minute window as the web flow.
- **Submit:** tapping Submit on a specific review (or on the application's page in JobPilot) is the separate
  `SUBMIT_APPLICATION` consent for that job, recorded at that moment.

## Consequences

**Positive.** The Approval-required mode now has a real submit path; users can apply from a phone without installing
the extension; the approval is bound to what the user saw, not to a job id.

**Negative / costs.** A form is filled twice (two browser runs per submitted application). A form that renders
differently on every load (random field order with changing labels, per-load hidden fields) can never be approved and
falls back to "open the form". The 24-hour window means stale reviews must be refilled.

**Not changed.** No external logins are stored; sign-in portals and verification checks still hand over to the user;
CAPTCHAs are never solved.

## Verification

`tests/remote-apply.test.ts`: approve → exactly one click and `SUBMITTED`; form changed after review → no click;
unconfirmed → `SUBMISSION_UNKNOWN`, never retried; Manual mode and operator switch off refuse approval; double tap
refused; another user cannot approve; stale, incomplete, superseded or different-form approvals refused; fingerprint
unit checks. `tests/generic-submit.browser.integration.test.ts` (real Chrome): an approved single-page form on an unknown
site is submitted once and confirmed; wording that was already on the page gives `SUBMISSION_UNKNOWN`; multi-step and
sign-in forms are never clicked; no approval or a page that left the public internet sends nothing.
