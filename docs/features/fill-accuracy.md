# Form-fill accuracy

How well JobPilot fills application forms, measured three ways.

## 1. Your reviews (the real accuracy)

"Filled and checked" proves a value stuck in a field, not that it was the right field. So after a form fill, the review list on the job's page has a **Wrong** box next to every field JobPilot filled. Tick the wrong ones, or none, and choose **Save review**.

- **Correct** = filled fields you didn't mark wrong ÷ filled fields, **over reviewed forms only**. Unreviewed forms never make the number look better.
- **Filled by JobPilot (coverage)** = fields it filled and checked ÷ fields that needed an answer (filled, plus left for you). Optional fields it skipped aren't counted.
- Also counted: values that **didn't stick**, **required fields left for you**, and forms **stopped** at a sign-in or verification check.
- AI-matched fields get their own accuracy, so you can see whether AI matching earns its place.

## 2. Who sees what

| Who | Where | What |
|---|---|---|
| **You** | Dashboard → *Form-fill accuracy* (last 30 days), `GET /api/v1/accuracy` | Your own numbers, overall and per site. Nobody else's. |
| **Operators (admins)** | `pnpm admin accuracy [--days 30]`, `GET /api/v1/admin/accuracy` (admin only) | Totals across all users by portal, and by employer site only when at least **3 different users** filled forms there. Smaller sites are folded into "other sites", so a number can't point at one person. No user ids, no names, no field values. |

Reviews store only the **positions** of wrong fields (`prefill_reviews`), never values. They're included in your data export and deleted with your account.

## 3. Live test run (before anyone relies on it)

`pnpm eval:forms` runs ordinary form fills against real public postings with a **made-up applicant** (Testa Evalworth, `example.com` email). It **never submits.**

```bash
pnpm collect                         # get postings first
pnpm eval:forms --from-db 25         # 25 recent Greenhouse/Lever/Ashby postings, taken in turn from each portal
pnpm eval:forms --from-db 25 --ai    # also with AI field mapping (needs JOBPILOT_LLM_* set)
pnpm eval:forms --urls my-urls.txt   # or your own list, one URL per line
```

### Draft quality (`--drafts`)

`pnpm eval:forms --from-db 25 --drafts` also drafts the open questions ("Why do you want to join us?", "Describe a project") with the same grounded generator as production. It drafts from five **made-up career facts** (`EVAL_STORY` in `fill-eval.ts`), never your own. Needs `JOBPILOT_LLM_PROVIDER` and `JOBPILOT_LLM_MODEL`.

In the report, drafted answers are marked **AI draft** with the full text. Mark a draft **wrong** if it:

- states anything the five facts don't say (an invented number, employer or skill);
- is generic filler that would fit any company;
- doesn't answer the question asked.

Drafts are scored with the other fields, so the "Correct" figure includes them.

- **The report** is written to `eval-out/<time>/report.md`. It has one table per form (label → which fact → value → result) and a screenshot for each.
- **Correctness:**
  1. Open each screenshot.
  2. Put the positions of wrongly filled fields in that form's `"wrong"` list in `report.json` (use `[]` if all are right).
  3. Run `pnpm eval:forms --score eval-out/<time>/report.json`.
- **GitHub:** the `form-eval` workflow runs this on 24 live forms whenever the form-filling code changes, and on request (Actions → form-eval → Run workflow). It posts the summary on the PR and keeps the report and screenshots as a run artifact for 14 days. It never blocks a merge, because live sites change.
- **Be gentle:** forms are tried one at a time, 3–4 seconds apart.

## Limits of the numbers

- **Coverage on live forms** can be measured automatically. **Correctness** needs a person's review, either yours on real applications or an operator's on the test run.
- **Small samples swing.** Read "80% over 5 reviewed forms" as a hint, not a rate.
