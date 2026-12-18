# Autopilot (built, switched off)

**Status:** Implemented on `feat/autopilot-features-disabled`. Every feature is **off** unless its environment flag is set. Turning one on changes the safety policy (`docs/automation-safety.md` §5–§7, §12), so record an ADR and the per-portal review first.

These are the ApplyPilot-style behaviours JobPilot can now represent, each gated separately and each built on top of the prefill rehearsal (`docs/features/prefill-rehearsal.md`).

## 1. What exists

| Feature | Flag | What it does when on |
|---|---|---|
| Remembered screening answers | `JOBPILOT_AUTOPILOT_REUSE_ANSWERS=true` | A question the user saved an answer for (`question` entries) is filled with that answer on later forms. |
| Sensitive defaults | `JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS=true` | Work authorization, sponsorship, salary, notice period, relocation and EEO questions are filled from the user's own category defaults instead of pausing. |
| Autonomous submit | `JOBPILOT_AUTOPILOT_SUBMIT=true` and `JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS=lever-rehearsal,greenhouse-rehearsal` | A `SUBMIT` run clicks the form's single submit button after every gate passes, then waits for a confirmation page. **Each user chooses it** by setting their execution mode to `AUTONOMOUS`; everyone else keeps "fill, you submit". |
`JOBPILOT_DATA_ENCRYPTION_KEY` (32 bytes, base64) is required for sensitive defaults: without it the flag stays off and those answers cannot be saved. Category answers (including EEO) are AES-256-GCM encrypted, bound to owner and purpose. Key backup and rotation: `docs/operations/encryption-keys.md`.

## 1a. No external logins

JobPilot does not store passwords or session cookies for LinkedIn, Workday, Indeed or any other site (`docs/architecture/data-boundaries.md`). Users sign in in their own Chrome; the extension fetches profile data and saved answers (`fill-data`, same switches as above) and fills the page in that tab. The server rehearsal only opens public forms and hands sign-in pages back to the user. `GET /api/v1/autopilot` tells the session page what is available to the signed-in user.

Users set the category answers on `/automation` (*Work authorization*; EEO answers have no page yet). Saved answers are managed at `GET/PUT /api/v1/application-answers` and `DELETE /api/v1/application-answers/:id` (`docs/api_contract.md` §7.7). They are only ever what the user typed; nothing is inferred from facts.

## 1b. Approved submit (Telegram, application page)

A user in the Approval-required or Autonomous mode can approve one reviewed fill; the submit run passes every gate below and, in addition, clicks only if it fills exactly what was reviewed (plan fingerprint). See [ADR-0003](../adr/0003-approved-submit-from-review.md) and [remote apply](remote-apply.md). Gate 2 then reads "mode is not Manual" and gate 3 is the press of Submit.

## 2. Submit gates (all must pass, else the run stays a rehearsal)

1. Submit flag on and the portal listed in `JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS`.
2. The user's execution mode is `AUTONOMOUS`, checked when the run is queued and again when it starts.
3. Separate submit consent for this job (`submitConsent: true`, scope `SUBMIT_APPLICATION`, 30 minutes), in addition to the fill consent.
4. No field needs the user's input, and every required field was filled and read back correctly.
5. No visible CAPTCHA, verification check or sign-in wall at the moment of submitting.
6. Exactly one visible submit button in the form; otherwise nothing is clicked.
7. No earlier `SUBMITTED` or `SUBMISSION_UNKNOWN` run for this job.

## 3. Outcomes

- `SUBMITTED` only when the page after the click shows a confirmation ("Thank you for applying", "Application submitted", a `/thanks` or `/confirmation` page). A database CHECK refuses `submitted=1` on anything else.
- `SUBMISSION_UNKNOWN`, shown to users as **"Submission not yet confirmed: finish it manually"**, when the click happened but no confirmation appeared, the browser failed after the click, or the process died during a submit run. It is **never retried automatically**; the job moves to manual submit with a link to the form, so the user checks their email or the portal and submits it themselves if needed. (The internal code stays `SUBMISSION_UNKNOWN` to match ADR-0001.)
- `NEEDS_USER_INPUT` with "Not submitted: …" when a gate failed before any click.

## 4. Verification checks (CAPTCHAs)

JobPilot does not solve CAPTCHAs, in any environment. Solving one defeats the employer's bot protection, breaks portal terms and `docs/automation-safety.md` §3, and the code would behave the same in dev as in production. Instead:

- Default: the run stops as `BLOCKED` and hands over to the user.
- Dev (`NODE_ENV` not production, `JOBPILOT_PREFILL_HEADFUL=true`): the visible browser waits up to `JOBPILOT_PREFILL_HUMAN_WAIT_MS` (default 3 minutes) for **you** to solve it in the window, then continues. The CLI does the same with `--headful`.

## 4a. Confirmation pages (checked 2026-12-04)

- **Greenhouse:** public confirmation pages live at `job-boards.greenhouse.io/<board>/jobs/<id>/confirmation` and say "Thank you for applying" with varying follow-up text; some boards show only the MyGreenhouse sign-in prompt. Both the URL and the text are recognised (fixtures in `tests/autopilot-security.test.ts`).
- **Lever:** the hosted flow ends on the posting's `/thanks` page, recognised by URL or "Application submitted". Employers can configure their own success page instead (Lever's "Application Success Page"); an unrecognised page becomes "not yet confirmed" and goes to manual.
- Not done: a real end-to-end submission. Sending test applications to real employers (or Lever's demo account, which Lever asks people not to use) is not appropriate; verify with your own test posting or an employer who agrees.

## 5. Trade-offs

- **Speed vs accuracy.** Defaults for salary or sponsorship answer every form the same way; a role in another country may need a different answer. That is why the flag is separate from remembered answers.
- **Sensitive data.** EEO defaults are stored like other profile facts (plaintext in the private SQLite file). Add encryption at rest before enabling this flag for users.
- **Automation vs account safety.** Submitting at volume is what gets candidate accounts and the product flagged by portals. Keep per-user rate limits (5 runs/hour today) and per-portal review.
- **No retries.** An unknown outcome costs the user a manual check, but a duplicate application costs more.

## 6. Verification

- `tests/autopilot.test.ts`: flags default off; category matching; planner unchanged with flags off; defaults/remembered answers with flags on; declarations still never ticked; every submit gate; confirmed vs unknown vs pre-click refusal; crashed submit runs become unknown and are not re-run; duplicate submissions refused; database CHECK; saved-answer validation and tenant scope.
- `tests/stagehand-session.integration.test.ts`: real Chrome clicks submit on a local form; a thank-you page gives `SUBMITTED`, an unchanged form gives `SUBMISSION_UNKNOWN`, and each makes exactly one POST.
- `tests/prefill-api.integration.test.ts`: over HTTP, `mode: SUBMIT` is refused while off, saved answers are tenant-scoped, and a saved sponsorship default is not used while its flag is off.

Not verified: live Greenhouse/Lever confirmation pages. Capture them as fixtures before enabling submit for any portal.
