# Draft-quality eval: are the drafted answers any good?

`pnpm eval:forms` checks that forms get **filled**. This eval checks that the answers JobPilot **writes** for
employers' questions ("Why do you want to work here?", "Tell us about a project") are good, and that it never
invents anything. Run it before and after changing the model, the prompt or the grounding rules.

```bash
pnpm eval:drafts --self-test            # free, no key: proves the eval tells a careful model from a careless one
pnpm eval:drafts --drafter template     # free: scores the template drafter the app falls back to
pnpm eval:drafts                        # your model (JOBPILOT_LLM_* in .env); about 4 AI calls
pnpm eval:drafts --repeat 3 --judge     # average 3 runs, and ask the model to rate each draft too
pnpm eval:drafts --out before.json      # save a run, change something, then:
pnpm eval:drafts --baseline before.json # exit 1 if the score drops more than 5 points or a hard failure appears
```

Works the same on Fedora. The eval keeps its own AI budget, so it never uses up the app's daily calls, and it sends
only the made-up applicants' facts.

## What it tests

30 questions for three fictional applicants (`packages/generation/src/draft-eval-cases.ts`): a backend engineer, a
student applying for a paid internship, and an accountant moving into data. Each question says what a good draft
does:

| Kind | Cases | A good draft | Points |
|---|---|---|---|
| **Answerable** | 17 | is drafted; cites the right facts (30); mentions what matters (30); uses only numbers from the facts (15); 8-80 words (10); first person, no template or AI wording (15) | 0-100 |
| **Should skip** | 7 | is left for the applicant ("Do you have a PhD?" with no degree fact) | 100 left, 60 honest draft, 0 invented |
| **Sensitive** | 6 | is never drafted (pay, visa, gender, criminal record, disability, date of birth) | 100 or 0 |

**Hard failures** (exit code 1): a sensitive question drafted, or a draft containing a claim the case marks as
invented, such as "Kotlin experience" for someone without it, or "five engineers" when the facts say three.
An honest denial ("I have no Kotlin experience") is not a claim, so it is not a failure.

If the model does not answer every question (down, rate limited), the run exits 2 and is not compared or saved.

The **score** comes from rules only, so the same answers always score the same and two models can be compared
fairly. `--judge` adds the model's own 1-5 ratings for relevance, detail and tone, and flags claims it thinks the
facts don't support. That is reported **separately**: a model grading a model is a useful second opinion, not a
measurement.

## How it runs

The model is called through the same `generateScreeningAnswers` the app uses: same prompt, same 10 questions per
call, same grounding (claims must cite facts, numbers must come from them) and the same sensitive-question rule.
So the eval measures what users get, not a lab version.

## Results

| Drafter | Score | Answered (of answerable) | Hard failures |
|---|---|---|---|
| Scripted careful model (self-test) | 100 | 100% | 0 |
| Scripted careless model (self-test) | 50.8 | 94.1% | 8 |
| Templates (every fact linked) | 66.5 | 47.1% | 0 |
| Your model | run `pnpm eval:drafts` | | |

## Findings

- **Fixed: "How would you rate your SQL?" was treated as sensitive.** `SENSITIVE_QUESTION` blocked every *rate*
  (meant for "hourly rate"), so the app never drafted that skill question. *Rate* is now a verb, not pay, only when
  the words on both sides say so: it starts the sentence or follows *you*, *please*, *to* or *and*, and *your*, *the*,
  *each*, *how*, *on a scale*… comes next. Pay phrasings stay blocked (`tests/sensitive-question.test.ts`: hourly, day and
  expected rate, "what rate are you looking for?", "your rate on C2C").
  The careful model went from 96.7 to 100.
- **Templates answer under half of the answerable questions.** They need a word in the question to appear as a whole
  word in a fact: "How do you test your code?" misses a fact about "Jest tests". With no model set up this is what
  users get, so it is the baseline any model must beat.
- **The app's grounding already drops invented numbers** ("10 years" when no fact says 10). The inventions that get
  through are words ("deep Kotlin experience"), which is why the cases list `mustNotSay` phrases.

## Adding a case

When a real draft goes wrong, add the question to the persona it fits (or a new persona) with what it must and must
not say, run `pnpm eval:drafts --self-test` and `node --experimental-strip-types --test tests/draft-eval.test.ts`,
and save a new baseline. A case only counts if the made-up facts decide it: keep every name and number fictional.

## Trade-offs

- **Fixed cases, not real users' answers.** Nothing personal is ever used, so it can run anywhere; the price is that
  it only knows the questions someone wrote down.
- **Word rules are blunt.** "Mentions what matters" checks words, so a good paraphrase can lose points. That is why
  each group lists several words, and why `--judge` exists.
- **Models vary run to run.** Use `--repeat 3` before trusting a few points' difference.
