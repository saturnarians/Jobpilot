# Simulated users

How many matches would real people get, before you have real people? The simulator answers that on your own machine (works the same on Fedora or anywhere with Node 24), for free.

```bash
pnpm sim:users                                   # 300 users, 3,000 jobs, about 15 s
pnpm sim:users --users 1000 --jobs 10000 --seed 7
pnpm sim:users --json > sim.json                 # for comparing runs
pnpm sim:users --keep                            # keep the database and look at it with: JOBPILOT_DB_PATH=… pnpm admin matches
```

## What it does

1. Creates a **new database in a temporary folder**. It never opens your real one.
2. Generates jobs from templates across 12 role families (backend, data, design, finance…), with locations, work modes and 3–6 skills each. One "niche" family (firmware) has almost no postings on purpose.
3. Generates users with a role, a CV of varying detail (*rich*, *thin*, *empty*, or *career-switch*: a CV about their old job), a saved search (role only, role + remote, role + city, or none) and a minimum score (mostly the default 7).
4. Runs JobPilot's **real** scoring pass for each user, the same code the worker runs, with rules scoring only (no AI, so no cost and no key).
5. Prints the same *matches per user* report as the admin page, broken down by CV detail, search, minimum score and role.

The same `--seed` always builds the same world, so if a number changes between two runs, JobPilot changed, not the dice.

## What it can and cannot tell you

| Can | Cannot |
|---|---|
| Whether the default minimum score leaves typical users with too few or too many matches | How real people behave: who comes back, who applies |
| Which kinds of user end up with **zero** matches, and why | How real job feeds read (real postings are longer and messier) |
| The effect of a scoring or search change, before and after, on the same simulated users | How the AI score compares; it uses the rules score |

Treat it as a wind tunnel, not the weather: it is good for comparing changes, but its absolute numbers aren't a forecast.

## Results (seed 42, 300 users, 3,000 jobs)

| | Before (#69) | After word stems, title groups, search as target |
|---|---|---|
| Median matches per searching user | 0 | **48** |
| Users with zero matches | 136 (54%) | **62 (25%)** |
| Precision (matches in the user's own field) | 99.1% | **99.6%** |
| Zero-match users told why on the dashboard | — | **all 62**: 34 below minimum, 26 empty CV, 2 too few results |

By group (median, then share with zero):

| | Before | After |
|---|---|---|
| Detailed CV | 21 · 36% | 131.5 · 1% |
| Thin CV (title + 2 skills) | 0 · 53% | 34 · 15% |
| Empty CV | 0 · 100% | 0 · 100% (told to add a CV) |
| Career switcher | 0 · 96% | 0 · 96% (told to add skills for the new role) |
| Finance | 0 · 100% | 67.5 · 21% |
| Backend | 0 · 63% | 80 · 28% |

Read it with care: the title groups and the simulated roles come from the same everyday job names, so the simulation flatters them a little. Real data decides; watch *Zero matches* on the admin page after launch. The new risk is the other way, users with 100+ matches a week; the queue is ordered best first and the pipeline prepares the top 50, but the dashboard could group them if that turns out noisy.

Empty CVs and career switchers stay at zero on purpose: they have no evidence for the skills half of the score. The fix there is the user's (add a CV, add skills), so the dashboard asks for it.

### First run, before the fixes

Median **0** matches; **54%** of searching users got none; the average (31.5) was pulled up by users with 100+. What drives it:

- **CV detail.** Empty CVs: 100% zero, because JobPilot has nothing to match. Career switchers: 96% zero, because the CV describes the old job. Detailed CVs: median 21. *Product lesson: the dashboard's "add your CV" nudge matters more than any tuning.*
- **Search words are matched literally.** "finance" does not find "Financial Analyst", and "backend" misses "Software Engineer" and "Node.js Developer". Every finance user got zero.
- **Without AI, the job title carries half the score.** A detailed Node.js CV scores 2–4 out of 10 on a "Backend Engineer" posting with the same skills, below the default minimum of 7.

These point at possible fixes, each to be checked by re-running the simulation: word stems and title synonyms in search, a lower default minimum when no AI model is configured, and a nudge for users who had zero matches this week.
