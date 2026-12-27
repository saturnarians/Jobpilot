# Recommendations: fit scores, saved searches and the queue

JobPilot scores collected jobs from 1 to 10 against your resume. It shows the best ones under **Jobs → Recommended for you** and puts those at or above your minimum into a queue on the dashboard. **Nothing is submitted unless you turn on auto-submit for a search.** Otherwise you prepare, review and apply to each job yourself.

## How it works

1. **Save a search** (Jobs → search → *Save this search*): a role or skill, a location ([how places are matched](location-matching.md)), remote only, and a minimum score (default 7). You can keep up to 10 searches and pause or delete them.
2. **Scoring pass.** The worker runs this for each user every `JOBPILOT_RECOMMENDATIONS_INTERVAL_MINUTES` (default 6 h). You can also start it from *Score new jobs now*, or run `pnpm admin recommendations run <user>`.
   - Candidates are up to 1,500 recent jobs matching each search. The same opening from several sources counts once ([duplicates](job-sources.md#duplicates)).
   - **Stage 1: rules (free).** A 0–100 score from title similarity (up to 50) plus skills from your resume found in the posting (up to 50). Skills only count as whole words, so "Go" does not match "Google".
   - **Stage 2: AI (1–10).** The highest-scoring jobs go to the configured model, best first, within three limits: `JOBPILOT_AI_SCORES_PER_USER_PER_DAY` (default 50), the user's share of all AI calls (`JOBPILOT_LLM_DAILY_CALLS_PER_USER`) and the shared daily total (`JOBPILOT_LLM_DAILY_CALL_LIMIT`, [AI budget](../operations/ai-budget.md)). Jobs with a rules score under 25 share almost nothing with your profile, so no call is spent on them.
   - A stored score is reused until your resume or the posting changes, so repeat passes cost nothing.
3. **Queue.** Jobs at or above the search's minimum are added once. A job you dismiss never comes back.
   - When a model is configured, only AI-scored jobs are queued. A word-matching estimate never pushes a job in front of you.
   - Without a model, estimates are queued, and they are labelled *est.* everywhere.
4. **Prepare → Ready → Approved.**
   - *Prepare* asks for the same consent as Instant Apply and reads the public job page.
   - The queue item turns **Ready** once the page has been read. You draft and check your materials there, then fill the form.
   - *Mark approved* records that you reviewed it. You submit on the employer's site, then mark it applied (`pnpm admin applications mark …` or the extension).

## Words and titles

People and employers name the same job differently. Search and the rules score both use `packages/matching/src/roles.ts`:

- **Word stems.** "finance" also finds "Financial Analyst"; "design" also finds "Designer". A light suffix stripper, not a full stemmer, and stems shorter than 4 letters are not used, so "pm" or "ux" never match inside other words.
- **Other names for the same job.** Small groups of titles that mean the same kind of work: "backend" also finds "Node.js Developer" and "Software Engineer". In search they're matched against **job titles only** (a description that mentions React is not a frontend job). In the rules score, a CV or search title in the same group as the job title counts as 80% of a title match.
- **Other spellings of the same thing.** `TERM_GROUPS`: "k8s" also finds "Kubernetes", "nodejs" finds "Node.js", "PostgreSQL" finds "Postgres", "CI/CD" finds "continuous integration". Unlike the title groups, these are matched in the **title and the description**, because they name the same tool, not a related one. Only true equivalents belong there ("React" is never "Vue"). Rules that keep it precise:
  - A plain word under 4 letters is never searched for (as a substring "ai" is inside "maintain", "go" inside "good", "aws" inside "laws"). It still *triggers* its group: "k8s" searches for "kubernetes". A short form with a digit or symbol is distinctive enough to search for (k8s, c#, .net).
  - Two-word product names are kept whole: "React Native" is never rewritten to "react.js native".
  - A rewrite the search finds already is skipped ("react" already finds "react.js"). At most 12 rewrites per search.
- **AI engineering is its own kind of job.** "AI Engineer", "LLM Engineer", "GenAI Engineer", "ML Engineer" and "NLP Engineer" are one title group, so a search for any of them finds the others. ML titles also stay in the data group.
- **Meaning, not only words** (optional): [hybrid search](hybrid-search.md) lists jobs close in meaning under the word matches.
- **Your search counts as a target title.** A career switcher's CV names their old job; the search names the one they want. Both count for the title half of the score. The skills half still has to come from the CV, so a switcher with none of the new job's skills stays below the bar until they add them.

To add a group: edit `ROLE_GROUPS` (or `TERM_GROUPS` for spellings), add a case to `tests/roles.test.ts`, and re-run `pnpm sim:users` to check precision does not drop. Searches already saved are re-scored on their next pass (the search words are part of the profile hash).

## No matches

When a user has active searches that have all run, and nothing was queued for them in 7 days, the dashboard says why, first match wins:

| Reason | What the user sees | Why this order |
|---|---|---|
| CV is empty | *Add your CV to get matches* | Fit is judged from the CV. Ranking jobs on the search words alone would score every result the same, so JobPilot doesn't pretend. |
| Searches find fewer than 5 jobs | *Broaden your search* (with the count) | Nothing to score. |
| Best fit is below the minimum | *No matches this week: best fit was X/10, your minimum is Y* | Add skills for the role (projects and courses count) or lower the minimum. |

## Fit on every job card

When you're signed in, each card on **Jobs** shows a fit badge.

- **Your AI score** appears when one is stored for that job and is still valid (same resume, same posting).
- **Otherwise, a free word-match estimate** is shown, marked *est.*
- **Score these with AI** replaces the estimates on the listed jobs (up to 50) with AI scores, within your daily AI scoring limit. Nothing is queued.

Cards with no resume behind them say *"Add your resume to see how well each job fits you."*

API: `GET /api/v1/jobs` returns `fit: {score, method, reasons}` per job and `fitStatus` (`OK`, `NO_PROFILE`, `SIGNED_OUT`). `POST /api/v1/recommendations/score {jobIds}` scores the listed jobs (6 calls per 10 minutes).

## What the model sees

- Your target titles (resume label and past positions), your skills, and a short summary of your background.
- **Not** your name, email, phone, address, links or saved answers.
- The job posting, which is treated as untrusted data. It is fenced in its own block, and the model is told to ignore instructions inside it.
- The answer must be exactly `{score: 1–10, reasons ≤3, missing ≤5}`. Anything else is discarded.
- If the provider fails or times out, AI stops for that pass and the rest are estimated.

## Cost

| Setup | Cost per pass |
|---|---|
| No model | Free. Estimates only. |
| Local model (Ollama / llama.cpp on your Fedora machine) | Free. Mind the time: about 2–10 s per job on CPU. |
| Hosted (Gemini free tier, OpenAI…) | At most 50 calls per user per day by default. Each call is about 1–2k input tokens and 400 output. |

## API

All routes need a signed-in session. Write routes also need a same-origin `Origin` header.

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/api/v1/saved-searches` | `{name, query?, location?, workMode?: REMOTE\|HYBRID\|ONSITE\|LOCAL\|'', minScore?: 1–10, minPay?, payCurrency?, includeUnstatedPay?, exclude?: string[]}`. Needs at least one filter. Max 10. A `minPay` (yearly) needs a 3-letter `payCurrency`; see [search-chat.md](search-chat.md) for how pay and avoid words filter. |
| PATCH/DELETE | `/api/v1/saved-searches/:id` | Partial update, including `active`. |
| GET | `/api/v1/recommendations?minScore=7&limit=20&offset=0` | Best first. Includes `method` (`AI`/`RULES`), `reasons`, `missing` and `queueStatus`. |
| POST | `/api/v1/recommendations/refresh` | Runs a pass now (3 per 10 min; up to 15 AI scores per call). `{minScore?}` overrides the searches' minimums. |
| GET | `/api/v1/queue?status=QUEUED,READY` | Items plus `counts` by status. |
| POST | `/api/v1/queue/:jobId/prepare` | `{consent:{processJobPage:true, policyVersion:'1'}}` → `{sessionId}`. |
| POST | `/api/v1/queue/:jobId/dismiss` | Also works for a recommended job that was never queued. |
| POST | `/api/v1/queue/:jobId/approve` | Only from `READY`. |

## Operators

```bash
pnpm admin recommendations run ada@example.com --min-score 8   # score now; audited
pnpm admin recommendations list ada@example.com --min-score 7   # "~" marks an estimate
pnpm doctor                                                     # shows the cap and interval
```

## Data

The tables are `saved_searches`, `job_scores` (one row per user and job, with profile and job hashes) and `application_queue` (one row per user and job), all created by migration 020. All three are deleted with the user's account.

## What happens next

- To prepare and fill matches automatically, with daily caps, parallel workers and bulk actions, see the [hands-off pipeline](pipeline.md).
- Coming next: AI form filling on any site, Ashby first, then Workday through the extension.
