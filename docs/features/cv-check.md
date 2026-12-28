# CV check

How recruiters and applicant tracking systems (ATS) read your CV, and what to fix first. Three parts, like Resume
Worded's: a general **score**, a **match with one job**, and an **ATS reading** of the file you send. Rules only:
free, the same answer every time, nothing sent to an AI model. It only suggests; your resume changes when you edit it.

Where: **Resume → CV check** (`/resume/check`), and **Check my CV for this job** on a job on the Jobs page.

```mermaid
flowchart LR
  R[Your resume] --> S[Score out of 100<br/>Impact · Brevity · Style · Sections · Soft skills]
  R --> M[Match with a job<br/>required / preferred skills, title]
  R --> A[ATS reading<br/>generated CV or uploaded file]
  S --> F[Fixes, each with an Edit link]
```

**On the overview** (`/dashboard`): a "Your CV score" card shows the score, your level and the three checks that would
gain the most points, each linking to the field to change, plus **Open CV check**. It loads after the rest of the page
and hides itself if the check fails, so the overview never waits for it. The code lives in `packages/ats-cv-check`.

## The score (`packages/ats-cv-check/src/check.ts`)

| Group | Points | Checks |
|---|---|---|
| Impact | 34 | results with numbers (14) · strong action verbs, not "Responsible for" (10) · verbs not repeated 3+ times (4) · growth and leadership, or initiative at entry level (6) |
| Brevity | 22 | points of 4 to 30 words (8) · 2 to 8 points per role (4) · overall length (6) · no filler such as "hard-working", "team player" (4) |
| Style | 20 | no "I", "my" or "we" in points (5) · active voice (4) · dates that make sense (5) · contact details and a link; no "Objective" or "References on request" (6) |
| Sections | 14 | a 15 to 80 word summary (4) · experience, or projects at entry level (4) · education (3) · at least 5 skills (3) |
| Soft skills | 10 | communication, teamwork, leadership and problem solving, each shown in what you did (2.5 each). Listing "Teamwork" as a skill shows nothing. |

**The level adapts the targets.** Entry (student, intern, junior, or under 2 years), mid (2 to 6) or senior (6+), from
your headline, roles, study dates and work dates; the page says why. Entry level needs numbers in a quarter of points
(senior: half), counts projects as experience, asks for initiative rather than leadership, and expects about one page.

**Every issue names its field.** `work.1.highlights.0` becomes an **Edit** link to `/resume/experience#work-1`, which
opens that job in the editor. Fixes are listed biggest gain first.

## The match with a job (`packages/ats-cv-check/src/relevancy.ts`)

`GET /api/v1/cv-check/job?jobId=…` (or `?sessionId=…` for a job you opened).

- **80%:** the skills the posting asks for that your CV shows. Required skills count 3×, preferred 1×, others 1.5×.
  Required or preferred comes from the posting itself: headings ("Requirements:", "Must have", "Nice to have:",
  "Bonus") and wording ("GraphQL is a plus").
- **20%:** how close your titles are to the job title (the same title groups as matching).
- Only skills in `vocabulary.ts` count, so ordinary posting words never lower the score. Other spellings count
  (k8s = Kubernetes, Postgres = PostgreSQL), plurals count, and words that are too often plain English are never
  read as skills ("go live" is not Go, "node.js" does not mean JavaScript).
- Missing skills are shown as *add it if you have used it, in a point that shows how*. Never added for you.

## The ATS reading (`packages/ats-cv-check/src/ats.ts`)

`POST /api/v1/cv-check/ats` with `{}` (the CV JobPilot generates and attaches) or `{ "cvId": "…" }` (a file you
uploaded). The file is read by the same rules-only reader as CV import (pdfminer, Mammoth), then compared with your
resume: name (and that it was read *as* the name), email, phone, each title, employer and start year, skills, the
Experience / Education / Skills headings, and how much of the file could not be placed (columns, tables, icons).
The page shows the text the parser read, so a scrambled layout is plain to see. 20 readings an hour per user.

## Trade-offs

- **Rules, not judgment.** The score sees whether a point is clear and measurable, not whether it is impressive.
  AutoFix (AI rewriting from your own facts, which you approve) is a separate change.
- **A fixed skills list.** It keeps scores honest, but a skill missing from `vocabulary.ts` is not counted; add it.
- **Headings drive required vs preferred.** A posting that lists everything as one paragraph counts its skills as
  "mentioned" (1.5×).
- **No LinkedIn review**, by choice.

## Tests

`tests/cv-check.test.ts` (rules, levels, edit links, job match, ATS comparison), `tests/cv-check-api.integration.test.ts`
(the API, with real PDF readings of a generated and an uploaded CV), `tests/cv-check.browser.integration.test.ts`
(the page in Chrome, an Edit link opening the right job, the job match on Jobs, and axe).
