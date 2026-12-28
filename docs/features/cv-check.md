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

## AutoFix

On the CV check page, each issue on a job or project point, or on the summary, has **Fix it**. It proposes a
rewrite under the issue: you can edit it, add a missing detail ("Missing a number or result? Type it") and press
**Rewrite with this**, then **Accept** (saved to your resume) or **Discard**. Nothing is saved before Accept.

**The rule: a rewrite says nothing new** (`addsNothing` in `packages/ats-cv-check/src/autofix.ts`).

- Every meaningful word must come from the original point, or from what you typed for this fix. For the summary,
  from anywhere in your CV.
- Only the opening verb may change, and only to a strong action verb ("Responsible for payout workers" →
  "Ran payout workers"). Verb forms match ("rewrote" = "rewriting", "cutting" = "cut").
  A verb that claims a result or a rank ("Reduced", "Doubled", "Led") must be in your words; "Managed" and "Owned" are
  allowed for "Responsible for" and "In charge of".
- No number may be added, changed or dropped, unless you typed it.
- A "not", "no" or "without" may not be dropped.
- A proposal that breaks the rule is dropped, and the rules-only fix is proposed instead, with the reason shown.

| Proposed | Kept? |
|---|---|
| "Ran payout workers" for "Responsible for payout workers" | yes |
| "Led a team of 5…" for the same | no: invents a team and a number |
| "Built settlement APIs handling 2M transfers a month", when you typed "handling 2M transfers a month" | yes |
| the same, when you typed nothing | no |
| "by 50%" for "by 40%", or the 40% dropped | no |

**When the AI is used:** only when you allow AI drafting (Account → AI, off for new accounts), a model is set up, and
there are AI calls left today. One AI call per proposal, sent the point alone (the summary also gets your CV's text),
never your contact details. Otherwise the **rules-only fix** is proposed: no "I"/"we" at the start, no filler words,
your typed detail added at the end.

**Saving:** `POST /api/v1/cv-check/autofix {path, answer?}` proposes; `POST /api/v1/cv-check/autofix/apply
{path, original, text, version}` saves the text you accepted (or your edit of it) only if that line and your resume
are still what you saw. 60 proposals an hour per user.

## Download your CV (Word or PDF)

**Resume → Copy of your resume** and the CV check page have **Download Word** and **Download PDF**
(`GET /api/v1/resume/export?format=docx|pdf`; no format still gives the JSON Resume file). The file is made from the
resume as saved now, so it includes every AutoFix you accepted, in the same one-column layout JobPilot attaches when
it applies (`renderBaseCv` in `packages/tailoring/src/tailor.ts`, files from `packages/documents`). Named after you,
in plain letters ("Adébáyọ̀ Ọlá" → `Adebayo-Ola-CV.docx`). 60 downloads an hour per user.

**Letters outside Western European text.** Word keeps every character. The PDF uses the standard Helvetica font,
which has no Yoruba, Igbo or Hausa letters, so it keeps the base letter instead of printing "?": "Adébáyọ̀ Ọlá" → "Adébáyo Olá",
"Ṣẹ̀gun" → "Segun", "₦" → "NGN". This also fixes the PDF attached to applications. Scripts with no base letter
(Chinese, Arabic) still print "?" in the PDF: embedding a full Unicode font would fix that, at about 700 KB per file.

## Trade-offs

- **Rules, not judgment.** The score sees whether a point is clear and measurable, not whether it is impressive.
- **One plain layout.** Word and PDF use the one-column layout ATS software reads best; there is no choice of
  designed templates yet. Plain reads better for an ATS and looks less polished to a person.
- **AutoFix is careful on purpose.** It can only reword what you wrote; a result it cannot know (a number, an outcome)
  must come from you. That makes it weaker than a rewriter that invents, and safe to accept.
- **A fixed skills list.** It keeps scores honest, but a skill missing from `vocabulary.ts` is not counted; add it.
- **Headings drive required vs preferred.** A posting that lists everything as one paragraph counts its skills as
  "mentioned" (1.5×).
- **No LinkedIn review**, by choice.

## Tests

`tests/cv-check.test.ts` (rules, levels, edit links, job match, ATS comparison), `tests/cv-check-api.integration.test.ts`
(the API, with real PDF readings of a generated and an uploaded CV), `tests/cv-check.browser.integration.test.ts`
(the page in Chrome, an Edit link opening the right job, the job match on Jobs, AutoFix accepted and saved, and axe).
`tests/cv-download.integration.test.ts` downloads both files and reads them back with the ATS reader (Yoruba name,
₦, file names).
`tests/cv-autofix.test.ts` covers the no-new-claims rule, the rules fix, and the AI, no-AI and out-of-calls paths with a stand-in model.
