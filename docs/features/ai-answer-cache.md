# Remembered AI answers

When JobPilot asks a model a question it has already asked, with the same model and the same prompt, it uses the
stored answer: no new call and no AI budget spent, across users, worker processes and restarts. Identical questions
asked at the same moment share one call. Code: `packages/generation/src/answer-cache.ts`; table `ai_answer_cache`.

## What is remembered, and for whom

| Question | Shared with | Why it's safe to reuse |
|---|---|---|
| **Is this page one job?** (`PAGE_KIND`, pasted links) | everyone | The page is public: the same page gets the same answer whoever pastes it. A link shared in a Telegram group is judged once, not once per person. |
| **Which saved facts answer these form fields?** (`FIELD_MAP`, AI form filling) | everyone | The question holds field labels and fact *names* only, never values. The same job form with the same fact names gets the same map. It used to be remembered per user, in one process, until a restart. |
| **How well does this person fit this job?** (`JOB_FIT`) | that person only | Their profile is in the question. Kept with `user_id`, exported and deleted with their account. |

Never remembered: CV highlights, cover letters and answers to employers' questions (asking again should give a new
draft), search chat, and reading a CV. Adding a purpose means adding it to `CACHEABLE`, with its scope.

## Details

- **The key** is a hash of the scope, model, purpose, prompt version, instructions, question, reply format and
  length limit. A new model or prompt version is a new question. The question itself is not stored.
- **Only good answers are kept.** The caller's own check (the parser) must accept an answer before it is stored, so a
  malformed answer is never replayed. Failures, timeouts and "out of budget" are never stored either.
- **Expiry:** `JOBPILOT_AI_CACHE_DAYS` (default 30); the worker deletes expired answers hourly.
  `JOBPILOT_AI_CACHE=off` turns it off (every question is a call, as before).
- **Logs:** the worker's `recommendations_pass` line has `aiFromCache`.

## How much it saves

It depends on how often the same question comes back, so it is counted, not assumed
([load-testing.md](../operations/load-testing.md#pipeline-throughput) counts identical repeated calls):

- **Pasted links and form fields:** the more people paste the same link or apply to the same form, the more it
  saves. 50 people pasting one link: 1 call instead of 50 (`tests/ai-answer-cache.test.ts`).
- **Job fit:** small. Scores were already reused while neither the CV nor the job changed; the cache adds the cases
  where a job changed only in ways the model never sees (text past the 6,000 characters it reads, the work mode). On
  the 5,000-user simulator, there were no identical repeated fit questions.

## Trade-offs

- **An old answer can be used for up to 30 days.** For a public page that changed (a job closed), the rules and the
  page check at apply time still run; lower `JOBPILOT_AI_CACHE_DAYS` if that matters more than the calls.
- **One database read per cacheable question** (a primary-key lookup, well under 1 ms), and a row per answer.
- **Shared answers come from someone else's call.** That is the point for public pages and form labels, and why
  anything with a person's own words or facts is per user or not cached at all.
