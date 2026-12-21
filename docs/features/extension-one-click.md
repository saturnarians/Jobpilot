# One-click apply in the Chrome extension

**One button: Apply with JobPilot.** It replaces Connect, Continue, Capture, the consent tick, Send, Fill and the per-site Allow buttons.

## What one click does

| Step | What happens | Why it is safe |
|---|---|---|
| First click only | Chrome asks **once** for access to your JobPilot server and the supported ATS hosts, and opens JobPilot to sign in. | Both prompts start inside the click (Chrome needs its gesture). Hosts are optional and revocable in `chrome://extensions`. |
| Send | The page is captured and sent to JobPilot; the panel waits until it is read. | The button text says the job is sent. The snapshot is bounded and credential-like URL parameters are stripped, as before. |
| Same job? | A page of a job you already sent (Lever `/apply`, Ashby `/application`, the next Workday step) reuses that job. | Kept in `chrome.storage.session` only. |
| Open the form | On a Lever or Ashby posting with no form, the tab goes to its application page. | A navigation by URL, never a click on the employer's page. |
| Profile | Your candidate profile is picked if you have exactly one. The first time you have a resume or a CV and no profile, JobPilot makes one called "My resume" with all your facts and newest CVs. See, edit and archive profiles under Resume → Profiles (`/resume/profiles`). | With several, JobPilot asks you to choose: no guessing. |
| Fill | Empty fields get your confirmed facts, approved drafts and saved answers (autopilot flags). | Same values and rules as before: no overwriting, no logins, no equal-opportunity steps. |
| Draft (optional) | Open questions still empty are drafted in one call and outlined in orange. | Needs the Settings switch, generation on in JobPilot settings and `JOBPILOT_PREFILL_AI_DRAFTS=true`. Grants that job a screening-answers consent (24 h, ≤ 2 drafts). Sensitive questions are never sent. Drafts are saved as *needs your review*. |
| Report | Lists what was filled, the drafts, and what is still yours. | It never submits. |

## Server: `POST /api/v1/instant-apply/sessions/:id/quick-fill`

Scope `instant_apply:quick_fill`, bound extension origin required. Body: `{ draftOpenQuestions?: boolean, questions?: string[] }` (≤ 10 questions, ≤ 500 chars each).

Returns `{ fields, profileAutoSelected, drafts: [{ question, answer, sources }], draftMaterialId, draftsSkipped, automatedSubmission: false }`. `draftsSkipped` says why there are no drafts: `NOT_REQUESTED`, `DISABLED`, `GENERATION_DISABLED`, `BUDGET_EXHAUSTED`, `PLAN_LIMIT`, `RATE_LIMITED` or `NOTHING_TO_DRAFT` (your facts did not support an answer, so none is guessed).

## Trade-offs

- **Fewer clicks, less review before sending:** the page is no longer shown to you before it is sent. It is the page you are on, bounded, and you can delete the job in JobPilot.
- **ATS access up front:** one prompt for all supported hosts instead of one per site when needed.
- **Implicit per-job consent:** the switch plus your global opt-in stand for the per-job consent click, for screening answers only.

## Not covered

Company career sites outside the supported hosts still need the toolbar icon clicked on that page (`activeTab`); Chrome gives no other way without broad host access.
