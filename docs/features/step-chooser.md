# Step chooser: the user's own AI picks the next button

**Status:** Implemented for JobPilot's own browser (fills started in JobPilot, by a saved search, Telegram or an assistant). Not yet in the Chrome extension.
**Code:** `packages/step-chooser`, `packages/browser-prefill/src/stagehand-navigate.ts`, `apps/api/src/routes/decision-model.ts`, migration 036.

Fixed rules choose almost every button. When they find no single Apply or Next button, the user's decision model may pick one. Without a key, nothing changes.

## Adding a key

Account → *Decision model*: choose Jev (TypeSafe), OpenAI or Gemini, paste your key, *Test and save*. The test asks the service one made-up question; a key that does not work is not saved. The service bills you directly.

- Needs `JOBPILOT_DATA_ENCRYPTION_KEY`. Keys are encrypted, bound to their owner, and left out of responses, exports and logs. Deleting the account deletes the key.
- The operator's own model (`JOBPILOT_LLM_*`) is never used instead.
- Admins cannot see, add or remove it in support access. The *Step chooser* agent switch turns it off.

## What happens on a page

1. Code lists up to 30 visible buttons (for a job page, also Apply-like links) and drops any that could send, pay, delete, sign in, upload or go back (`UNSAFE`). A form page with a sending button is the last page: the model is not asked.
2. The service gets the button texts, the heading near them, the page heading and the form's question labels. The user's facts and saved answers are blanked out first.
3. It returns one number or none. Jev answers under 0.7 confidence count as none.
4. The button is used only if it is still visible with the same text. The same holds as for every click apply: nothing the page tries to send gets out ([remote-apply.md](remote-apply.md) §3a).
5. The review says which button was chosen.

An error, a 10-second timeout or the 51st pick of the day means "none": the fill stops where it would have stopped before.

## Limits

- The unsafe-word list is mainly English. On a page in another language the network hold is the protection, not the list.
- An approved submit walks the form again, so it may ask again. A different pick gives a different fill, which is not submitted.
- A page that shows the user's details in a changed form (initials, a nickname) is not caught by the blanking.
- Jev's adapter follows TypeSafe's public documentation and has been tested against fakes only.

## Adding a service

One entry in `DECISION_SERVICES`, one branch in `createDecisionModel`, one case in `tests/step-chooser.test.ts`, and its name in `packages/legal/src/legal.ts`. Keep the address fixed.
