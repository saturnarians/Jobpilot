# AI form filling: Ashby and any public form

Form filling ([prefill rehearsal](prefill-rehearsal.md)) opens an application form in a server-side Chrome, fills what your confirmed facts support, reads every value back, and shows you a field-by-field report and a screenshot. **It never submits.** You review the form and submit it yourself.

This page covers what PR D added:

| | What | How to turn it on |
|---|---|---|
| **Ashby** | `jobs.ashbyhq.com/<org>/<id>` opens its `/application` form. | Add `ashby-rehearsal` to `JOBPILOT_PREFILL_ADAPTERS`. |
| **Any public form** | Company career pages and other ATS forms that no named handler covers. | Add `generic-rehearsal` to `JOBPILOT_PREFILL_ADAPTERS`. |
| **AI field mapping** | One model call per form for the fields the label rules could not place. | `JOBPILOT_PREFILL_AI_MAPPING=true` and a configured model ([LLM strategy](../llm-strategy.md)). |
| **Approved screening answers** | Fill the matching open-ended question, as the extension already did. | Always on. Only answers you approved for that job and profile are used. |

The pipeline's auto-fill ([pipeline](pipeline.md)) uses whichever of these are on.

## Ashby

- **Yes/No questions** are button pairs on Ashby. They are listed in the report so you see them, but never pressed: answering them is your decision. (The browser interface has no click operation at all.)
- **"Autofill from resume"** is skipped. Uploading there makes Ashby parse your CV and overwrite the form with its own guesses. JobPilot fills from your confirmed facts and uploads your CV only to the actual *Resume* field.
- **Location type-aheads** are filled as text. If the site reformats the value, read-back catches it and the field is marked for you to check.
- **Auto-submit** is not available for Ashby. Autopilot submit stays Greenhouse and Lever only.

## Any public form (`generic-rehearsal`)

This is for application forms on company sites and smaller ATSs. It is safe to enable because of these rules:

- **Public HTTPS only.**
  - The address must resolve to public IPv4 addresses. Plain HTTP, other ports, `localhost` and `*.internal` are refused. This is the same check that job-page extraction uses.
  - The check runs **before opening**, **after redirects**, and **again before the screenshot**, so a page cannot steer the browser to an internal address and have it photographed for you.
- **Never filled:** LinkedIn, Indeed, Glassdoor, ZipRecruiter and Monster, whose terms forbid automation, and Workday, which needs your own sign-in and is handled by the extension in your Chrome.
- **Never submits**, even if an operator lists it for autopilot. Confirmation pages on unknown sites cannot be recognised reliably.
- **Sign-in walls and visible verification checks** stop the run and hand over to you, as on every portal. Checks are never solved.
- **Paste the form's own link** if the job page only shows an *Apply* button that opens the form elsewhere. The report says so when no form is found.

Run the worker on a machine or network that does not expose internal services, as for any browser automation. Chrome's own Private Network Access rules add a second layer.

## AI field mapping

The label rules are exact and fill only when every word of a fact's name appears in the field's label. They miss things like *"Name"* (your fact is *full name*) or *"Where are you based?"* (*location*). For those fields only:

1. JobPilot sends the model the unmatched fields' **labels, types and options**. These are public page text, fenced as untrusted data. It also sends the **names** of your unused confirmed facts.
2. **Your values are never sent.** The model answers with pairs like `{field: 4, fact: "location"}`. The value is then typed into the page locally and read back.
3. Every pair must name a field that was offered and a fact that exists. It then goes through the same rules as a label match: sensitive and EEO questions stay with you, a dropdown needs an option that exactly matches your value, and each fact is used once.
4. The report marks these fields *"matched by AI; check it"*.

If the model fails, times out, or the daily budget (`JOBPILOT_LLM_DAILY_CALL_LIMIT`) is used up, the rules-only plan stands; nothing fails.

**Cost:** one call per form, about 1–2k tokens. It's free with a local model; on Fedora, run `ollama serve` and then `JOBPILOT_LLM_PROVIDER=ollama`.

## Open source considered

- **ApplyPilot** is AGPL-3.0, so it was used as a reference, not as code.
- **Commercial autofill extensions** (JobWizard, Jobsistant and others) send your profile to the model. JobPilot sends only fact names.
- **The browser layer** stays **Stagehand** (MIT), which was already in use. Its `observe()` locator (`JOBPILOT_PREFILL_AI_MODEL`) still works, one fact at a time. The new mapping does every field in one call and uses the main model setting.
