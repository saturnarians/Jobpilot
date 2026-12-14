# Choosing the next step, and filling signed-in sites

> **Changed before release:** the separate decision-model key, its table and the Jev adapter were replaced by the user's one own AI key. See [step-chooser.md](../../features/step-chooser.md) for what was built.

Status: approved 2026-12-14. Part 1 is built (docs/features/step-chooser.md); parts 2 and 3 are not.

## Why

Forms are left half-finished: JobPilot stops whenever the next button is not obvious, and the extension fills one page
at a time. Users should get further with one click, and still be the only ones who submit.

## What was decided in conversation (2026-12-14)

- Fixed rules make most choices. An AI model is asked only when they cannot decide.
- The AI is a slot, not a product: Jev or another model, **using the user's own key**.
- JobPilot also works in the user's open, signed-in Chrome, through the extension.
- On LinkedIn the user presses Next. JobPilot fills the open page only.
- The user presses Submit. Always.

## Goals

1. **Decision model slot.** Account → *Decision model*: choose a service, paste a key, *Test and save*, *Remove key*.
2. **Step chooser.** Rules first; if several buttons could be right, the user's model picks one or "none".
3. **Fill and continue** in the extension: Workday, Greenhouse, Lever, Ashby.
4. **LinkedIn Easy Apply:** fill the open page, behind its own switch.

## Not goals

Submitting from the extension; signing in, storing site passwords or cookies; solving human checks; searching or
scraping LinkedIn; Indeed, Glassdoor, ZipRecruiter, Monster; the AI writing answers (drafting already exists).

## It has failed if

A Submit, Send or Pay button is ever pressed; a key is shown again, logged or exported; or a user's details reach the
decision model.

## Approaches

| | Trade-off |
|---|---|
| A. Rules first, AI for ties (**chosen**) | Cheap, predictable, works without a key. Stops more often than B. |
| B. AI decides every step | Gets further on odd pages. Every page costs a call, and one wrong pick matters more. |
| C. Adopt Jev Ultrafast whole | Least to write. Tied to one product, and bypasses JobPilot's submit and sensitive-question rules. |

## 1. Decision model slot

- One internal contract: `choose(question, options) -> option number or none`. Each service is one small adapter.
- First adapters: **Jev** (TypeSafe's API) and the hosted services JobPilot already supports (**OpenAI**, **Gemini**).
  Adding another means adding one adapter and its tests.
- Fixed service addresses. Users cannot type an address: the server would call it, which could reach private systems.
  (My call. Operators who need a local model can add an adapter later.)
- Keys are encrypted with the existing secret box (`packages/security`), tied to their owner. They are write-only: the
  page shows only the service and last four characters. Excluded from export and logs; removed with the account; covered
  by `scripts/rotate-data-key.ts`. Without `JOBPILOT_DATA_ENCRYPTION_KEY` the section says it is unavailable.
- Admins in support access cannot see, add, test or remove a key.
- No key: fixed rules only, exactly as today. The operator's own model is not used as a silent substitute.
- A new agent switch, *Step chooser*, lets the user or an admin turn it off.
- 50 picks per user per day (my call), so a broken page cannot run up the user's bill. A slow or failed call counts as
  "none".
- The privacy policy must say that button and question labels go to the service the user chose.

## 2. Step chooser

1. Code lists the visible buttons and removes any that could send, pay, delete, sign in or leave the site.
2. One clear Next or Apply left: use it. No AI.
3. Several left: send their labels, the page heading and question labels. No values, no page address, no page HTML.
4. The answer must be a number from that list. Code checks the button again just before the click: still there, same
   label, still allowed.
5. "None", low confidence (under 0.7 where the service reports one), or anything unexpected: stop and say why.

Labels are untrusted page text. Because the AI can only return a number from an already safe list, a malicious label can
at worst choose the wrong safe button.

JobPilot's own browser (server fills) uses the same chooser and keeps its block on everything the page tries to send.

## 3. Fill and continue (extension)

```
[ Fill this page ]   [ Fill and continue ]

Page 2 · 6 filled · pressing "Save and Continue"…   [ Stop ]
Stopped: "Notice period" needs your answer.
```

- Starts only from the user's click, on the tab they are looking at. Stop works between every action. Changing tab or
  typing in the page stops it.
- Pages that are already filled are not overwritten (as today).
- It stops at: a sign-in or human check; an equal-opportunity page; a sensitive question without a saved answer the user
  allowed; any required field still empty, including Workday dropdowns; a page that did not change; 10 pages; and any
  page with a Submit button.
- **Pressing Next may save that page on the employer's site.** The panel says so before the first use. Unlike server
  fills this cannot be blocked: the site needs it to move on. So the button rules in section 2 are the only protection,
  and a form whose "Continue" secretly submits would be sent. Starting with four known portals keeps this risk small.

## 4. LinkedIn

- Off by default for each user, and the operator can switch it off for everyone.
- Turning it on shows: "LinkedIn bans extensions that automate activity on its site, and can restrict your account, even
  permanently. Filling only the page you have open lowers that risk but does not remove it."
- It fills empty fields in the open Easy Apply window when the user clicks Fill. It presses nothing, opens nothing and
  reads nothing else on LinkedIn. Chrome asks for access to linkedin.com only when the switch is turned on.
- The server-side block on LinkedIn stays.

## Order of work

1. Slot and chooser in JobPilot's own browser. Useful alone, no Chrome changes.
2. Fill and continue.
3. LinkedIn fill.

Each is its own pull request with its docs.

## Checks

- Chooser: never returns a Submit, Send or Pay button, with hostile labels and with a model that answers nonsense.
- Keys: encrypted at rest; absent from responses, export and logs; refused in support access; another user cannot use them.
- Chrome, on local copies of multi-page forms: every stop rule, and zero submissions.
- By hand before release: one real Workday and one real LinkedIn form. Tests cannot prove these.

## Left to the builder

Screen wording and layout, table and route names, and the exact list of blocked words (with tests, English first).
