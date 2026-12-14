# AI budget

Every call to the AI model first asks the budget. The budget caps your model bill and keeps one heavy user from using everyone's calls. When it says no, JobPilot uses its non-AI fallback (word-match scores, template drafts, rules-only form mapping) and tells the user why.

## Two limits, one count

| Setting | Default | What it limits |
|---|---|---|
| `JOBPILOT_LLM_DAILY_CALL_LIMIT` | 200 | Calls a day for **everyone together**. `0` turns AI off. |
| `JOBPILOT_LLM_DAILY_CALLS_PER_USER` | 100 | Calls a day for **one user**, all purposes together. `none` = no per-user share. |
| `JOBPILOT_AI_SCORES_PER_USER_PER_DAY` | 50 | AI *fit scores* per user per day. Counted inside the per-user share. |

Days are UTC: everything resets at midnight UTC.

Users who saved their own AI key (docs/features/own-ai-key.md) are outside both limits: their calls go to their own provider and count only toward `JOBPILOT_OWN_AI_DAILY_CALLS` (default 1,000 a day, row `own:<userId>`). `JOBPILOT_AI_SCORES_PER_USER_PER_DAY` still applies to them.

The count lives in the database (`ai_call_usage`, migration 033), so:

- **The API and the worker share it.** Before, each process (and each feature inside it) had its own in-memory 200, so the real ceiling was a multiple of the setting.
- **A restart or deploy keeps it.** Before, every restart started again from 0, so three deploys could turn "200 a day" into 800.

Each call is checked and counted in one transaction: the user's share first, then the daily total. If the total is full, the user's count is rolled back, so a refused call is never counted. Tested with two processes calling at once: the total is exactly the limit, never more.

## Sizing it

Think in users, not calls: **daily limit ≈ active users × calls a typical user needs**. A user who saves searches gets up to 50 AI scores a day, plus a few drafts and chats.

| Active users a day | Per-user share | Daily limit to set |
|---|---|---|
| 20 | 100 | 2,000 |
| 500 | 60 | 30,000 |
| 5,000 | 40 | 200,000 |

The daily limit is what protects your bill. Multiply it by your provider's price per call (see their pricing page) and make sure you can afford the result every day. With a local model (Ollama on your Fedora machine), calls cost only CPU time.

## What users see

- **Jobs and Recommended:** when AI is paused for them, a line says whose limit it was (theirs or JobPilot's) and that it resets at midnight UTC. Scores show as **est.** (word-match estimates), and the *Score these with AI* button is hidden.
- **Drafts:** cover letters, CVs and screening answers use the template, with a note saying why.
- The API returns `aiToday` on `GET /api/v1/jobs` and `GET /api/v1/recommendations`: `OK`, `USER_LIMIT`, `DAILY_LIMIT` or `OFF` (no model configured).

## Watching it

`/admin` → Health → **ai** shows today's calls against the limit for all processes, broken down by purpose (scoring, drafting, screening, form mapping, contacts, outreach, search chat, pasted-link checks), and how many users used their full share. It turns **DEGRADED** when the daily limit is reached: from then until midnight UTC everyone gets fallbacks. If it does that most days, raise the limit, lower `JOBPILOT_AI_SCORES_PER_USER_PER_DAY`, or switch to a cheaper model.

Rows older than 35 days are deleted automatically, and a user's own rows go when they delete their account.
