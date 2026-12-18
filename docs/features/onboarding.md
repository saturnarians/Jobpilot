# First-run setup

`/welcome` takes a new account from sign-up to its first matches in three steps. It has no tables or endpoints of its own.

| Step | What the person does | API |
|---|---|---|
| 1 | Uploads a resume and checks what was read. Nothing is written to the resume until **Save and continue**. | `POST /api/v1/profile/cv`, `/api/v1/resume/import/preview`, `/api/v1/resume/import/apply` |
| 2 | Picks up to 5 job titles (suggested from the resume), a location, words to avoid and filters. Each title is one saved search. | `/api/v1/saved-searches` |
| 3 | Sees the best matches, or why there are none and how to widen the search. | `POST /api/v1/recommendations/refresh`, `GET /api/v1/recommendations` |

- The Overview sends an account there when it has role `USER`, no resume, no saved search and no application, however it signed in.
  An admin who opens that account to help stays on the Overview.
- **Skip setup** is remembered in that browser (`localStorage`, `jobpilot.setup`). The Overview then shows the steps left:
  resume, job search and first application. That bar can be hidden too.
- Someone who left halfway continues at the first step that is not done. With both done, `/welcome` opens the Overview.
- The resume is read with simple rules, not AI, so nothing leaves the server in this flow.
