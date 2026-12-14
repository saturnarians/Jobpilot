# Extension: Fill and continue, and Submit after your tap

Status: built 2026-12-14. Changes two decisions of the design approved the same morning
(`docs/superpowers/specs/2026-12-14-step-chooser-and-fill-and-continue-design.md`, on PR #87): Chris decided that
the extension **may press the employer's Submit, but only on his tap in the panel after reviewing**, and that it
**fills equal-opportunity pages from his own saved answers**. Everything else in that design's section 3 stands.

## What you see

```
[ Apply with JobPilot ]  [ Fill and continue ]  [ Stop ]

Page 2 filled. Pressing "Save and Continue"…
Stopped: a required field needs your answer.   Your answer: Notice period

Last page reached. Submit sends this application to acme.wd5.myworkdayjobs.com now; it cannot be taken back.
[ Submit (presses "Submit application") ]
```

- **Apply** fills the page you are on and presses nothing (as before).
- **Fill and continue** fills each page and presses Next when there is exactly one clear Next button, up to 10 pages.
- On the page with the Submit button it stops and shows the review. **Submit** in the panel is the only way JobPilot
  presses the employer's Submit.

## When it stops

| Stop | Why |
|---|---|
| Sign-in page, human check | yours to do |
| Equal-opportunity page without your saved answers | see below |
| A required field still empty (inputs, choices, Workday dropdowns marked required) | listed in the panel |
| AI drafted answers on this page | read and edit them before moving on |
| No Next button, two ways forward, more than one form, Submit not clear (two, or an unlabelled one) | press the right button yourself |
| The page did not change after Next | usually an error message on the form |
| 10 pages | click again to keep going |
| You pressed Stop, or switched tab | |

Never pressed: anything that pays, deletes, withdraws, signs in or up, registers, cancels, goes back, uploads, saves
for later or applies with another site; and never Next on a page that shows a Submit button.

## Submit

1. The run stops on the page with exactly one Submit button and shows the review.
2. Your tap checks the page again: same tab, same address, same single Submit button, nothing required empty. If
   anything changed, nothing is sent.
3. Submit is pressed once. JobPilot waits up to 15 seconds for a confirmation ("Thank you for applying", "application
   submitted") that was not on the page before.
4. No confirmation: the panel says so and **never presses Submit again** (a second press could send a duplicate).

## Equal-opportunity pages (gender, ethnicity, disability, veteran)

Filled only from answers you saved in JobPilot, and only when the server says your sensitive-answers setting is on
(`sensitiveAnswers` in the quick-fill reply: `JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS`, which also needs
`JOBPILOT_DATA_ENCRYPTION_KEY`). A detail that is merely named "gender" never unlocks the page. Without the setting
the page is left alone and the run stops there.

With the setting off, the panel also drops any detail named gender, ethnicity, veteran or disability before filling
any page. Before this change, a profile detail with one of those names could be typed into an ordinary form's
"Gender" question. A consent box on that
page ("I have read and agree…") is never ticked: it stops the run for you.

## Risks you accepted

- **Pressing Next can save a page on the employer's site.** Unlike JobPilot's own browser, the extension cannot hold
  back what a page sends: the site needs it to move on. The button rules are the protection, so a form whose
  "Continue" secretly submits would be sent.
- **Submit in your own signed-in Chrome cannot be undone.** The panel's tap, the re-check and the single press are the
  protection.

## Tests

`tests/extension-fill-continue.browser.integration.test.ts` (real Chrome, local four-page form): stops on the
equal-opportunity page without your answers; fills it with them; stops for a required answer; reaches the last page
without sending; sends once on your tap and sees the confirmation; trick buttons (Pay, Sign in, Apply with LinkedIn,
two ways forward, Next beside Submit, an unlabelled submit). Breaking the "no Next beside Submit" rule or the
equal-opportunity guard fails them. `tests/extension-one-click.test.ts` checks the panel never clicks by itself and
presses Submit from one place only.

Not checked: real Workday, Greenhouse, Lever and Ashby forms (the sandbox cannot reach them). Try one real form
before relying on it.
