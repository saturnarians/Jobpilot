# AI form filling: Ashby and any public form

Form filling ([prefill rehearsal](prefill-rehearsal.md)) opens an application form in a server-side Chrome, fills what your confirmed facts support, reads every value back, and shows you a field-by-field report and a screenshot. **It never submits.** You review the form and submit it yourself.

This page covers what PR D added:

| | What | How to turn it on |
|---|---|---|
| **Ashby** | `jobs.ashbyhq.com/<org>/<id>` opens its `/application` form. | Add `ashby-rehearsal` to `JOBPILOT_PREFILL_ADAPTERS`. |
| **Any public form** | Company career pages and other ATS forms that no named handler covers. | Add `generic-rehearsal` to `JOBPILOT_PREFILL_ADAPTERS`. |
| **AI field mapping** | One model call per form for the fields the label rules could not place. | `JOBPILOT_PREFILL_AI_MAPPING=true` and a configured model ([LLM strategy](../llm-strategy.md)). |
| **Open-question drafts** | One model call per form for open-ended questions nothing else answered. Marked for your review; never auto-submitted. | `JOBPILOT_PREFILL_AI_DRAFTS=true`, a configured model, and generation consent for screening answers on that job. |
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

If the model fails, times out, or the daily budget is used up (the user's share or everyone's, [AI budget](../operations/ai-budget.md)), the rules-only plan stands; nothing fails.

**Cost:** one call per form page, about 1–2k tokens. The worker remembers the answer (up to 500 forms, until it restarts), so the same form with the same fact names costs nothing the second time. It's free with a local model; on Fedora, run `ollama serve` and then `JOBPILOT_LLM_PROVIDER=ollama`.

## Open-question drafts

Questions like *"Why do you want to work here?"* or *"Describe a system you designed"* used to stop a fill: no fact matches them, so a required one became *Your answer needed*. With drafting on:

1. After facts, saved answers, approved materials and AI mapping have had their turn, JobPilot collects the **free-text fields still empty** that read as questions (a textarea, or a text field ending in `?` or starting with *why / what / how / describe / tell us…*). Up to 10 per form.
2. **Sensitive questions are never sent** (salary, visa, sponsorship, right to work, EEO, health, criminal record…). They stay yours, as everywhere else.
3. One call drafts all of them with the same grounded generator as the *Screening answers* button. Every answer must cite the confirmed facts or resume lines it rests on; an answer that cites nothing is dropped. A question your facts cannot support is **left empty, never guessed**.
4. The batch is saved as a *Screening answers* material (*needs your review*) with provenance, and counts against the job's generation limit. If the limit is reached or consent was revoked, nothing is filled.
5. Drafts are typed in and read back like any value. The report marks them *"AI draft: read and edit it"* and names the facts used.
6. **Autopilot submit refuses any form that holds an AI draft**, whatever the flags say. You read it, then you submit.

**Privacy:** unlike AI mapping, drafting sends fact **values** and the job posting to the model. That is why it needs the same per-job consent as drafting screening answers by hand. With a local model (`ollama serve` on Fedora) nothing leaves your machine.

**Cost:** one call per form that has open questions, about 2–4k tokens. If the model fails or the daily budget is used up, the questions stay *Your answer needed*; the fill still finishes.

## Open source considered

- **ApplyPilot** is AGPL-3.0, so it was used as a reference, not as code.
- **Commercial autofill extensions** (JobWizard, Jobsistant and others) send your profile to the model. JobPilot sends only fact names.
- **The browser layer** stays **Stagehand** (MIT), which was already in use. Its `observe()` locator, which looked up one fact at a time, was removed: the mapping does every field in one call and uses the main model setting.
