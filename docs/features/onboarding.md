# First-run setup

`/welcome` takes a new account from sign-up to applying to its first matches in four steps. It has no tables or endpoints of its own.

| Step | What the person does | API |
|---|---|---|
| 1 | Uploads a resume and checks what was read. Nothing is written to the resume until **Save and continue**. | `POST /api/v1/profile/cv`, `/api/v1/resume/import/preview`, `/api/v1/resume/import/apply` |
| 2 | Picks up to 5 job titles (suggested from the resume), remote or local jobs (or both), a location, words to avoid and filters. Each title is one saved search. | `/api/v1/saved-searches` |
| 3 | Chooses how JobPilot applies: prepare matches automatically, also fill their forms (with the "My resume" profile, only where this server fills forms), who presses Submit (default: ask me first; "Let JobPilot submit for me" also turns on auto-submit for the searches, [ADR-0004](../adr/0004-pipeline-auto-submit.md)), and the [daily email](daily-digest.md) (on). Ticking a box is agreeing to the text under it. | `GET /api/v1/pipeline`, `GET /api/v1/candidate-profiles`, `PATCH /api/v1/execution-preference`, `PUT /api/v1/saved-searches/:id/automation` |
| 4 | Sees the matches that scored at least the chosen minimum, or why there are none. **Apply** on each one (two clicks: the agreement, then yes) opens the job page to prepare the application, as Prepare on the Jobs page does. | `POST /api/v1/recommendations/refresh`, `GET /api/v1/recommendations`, `POST /api/v1/instant-apply/intakes` or `/api/v1/queue/:id/prepare` |

- The Overview sends an account there when it has role `USER`, no resume, no saved search and no application, however it signed in.
  An admin who opens that account to help stays on the Overview.
- **Skip setup** with a resume but no saved search first saves up to 4 searches from the resume's job titles (the ones step 2 suggests), with every automation step off. It is remembered in that browser (`localStorage`, `jobpilot.setup`). The Overview then shows the steps left:
  resume, job search and first application. That bar can be hidden too.
- Someone who left halfway continues at the first step that is not done. With both done, `/welcome` opens the Overview.
- The resume is read with simple rules, not AI, so nothing leaves the server in this flow.
