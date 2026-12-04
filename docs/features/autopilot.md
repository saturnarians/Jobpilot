# Autopilot (built, switched off)

**Status:** Implemented on `feat/autopilot-features-disabled`. Every feature is **off** unless its environment flag is set. Turning one on changes the safety policy (`docs/automation-safety.md` §5–§7, §12), so record an ADR and the per-portal review first.

These are the ApplyPilot-style behaviours JobPilot can now represent, each gated separately and each built on top of the prefill rehearsal (`docs/features/prefill-rehearsal.md`).

## 1. What exists

| Feature | Flag | What it does when on |
|---|---|---|
| Remembered screening answers | `JOBPILOT_AUTOPILOT_REUSE_ANSWERS=true` | A question the user saved an answer for (`question` entries) is filled with that answer on later forms. |
| Sensitive defaults | `JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS=true` | Work authorization, sponsorship, salary, notice period, relocation and EEO questions are filled from the user's own category defaults instead of pausing. |
| Autonomous submit | `JOBPILOT_AUTOPILOT_SUBMIT=true` and `JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS=lever-rehearsal,greenhouse-rehearsal` | A `SUBMIT` run clicks the form's single submit button after every gate passes, then waits for a confirmation page. |

Saved answers are managed at `GET/PUT /api/v1/application-answers` and `DELETE /api/v1/application-answers/:id` (`docs/api_contract.md` §7.7). They are only ever what the user typed; nothing is inferred from facts.

## 2. Submit gates (all must pass, else the run stays a rehearsal)

1. Submit flag on and the portal listed in `JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS`.
2. Separate submit consent for this job (`submitConsent: true`, scope `SUBMIT_APPLICATION`, 30 minutes), in addition to the fill consent.
3. No field needs the user's input, and every required field was filled and read back correctly.
4. No visible CAPTCHA, verification check or sign-in wall at the moment of submitting.
5. Exactly one visible submit button in the form; otherwise nothing is clicked.
6. No earlier `SUBMITTED` or `SUBMISSION_UNKNOWN` run for this job.

## 3. Outcomes

- `SUBMITTED` only when the page after the click shows a confirmation ("Thank you for applying", "Application submitted", a `/thanks` or `/confirmation` page). A database CHECK refuses `submitted=1` on anything else.
- `SUBMISSION_UNKNOWN` when the click happened but no confirmation appeared, the browser failed after the click, or the process died during a submit run. It is **never retried**: the user must check their email or the portal first.
- `NEEDS_USER_INPUT` with "Not submitted: …" when a gate failed before any click.

## 4. Deliberately not built

- **CAPTCHA solving** (ApplyPilot's optional CapSolver). It defeats the employer's bot protection, breaks portal terms and the policy in `docs/automation-safety.md` §3. JobPilot keeps pausing and handing the check to the user.
- **Stored ATS logins.** Greenhouse and Lever forms need no account. This becomes relevant only with a Workday adapter; then credentials must be encrypted at rest and never placed in a model prompt (ApplyPilot includes them in LLM prompts).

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
