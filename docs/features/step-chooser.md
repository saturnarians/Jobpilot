# Step chooser: the user's own AI picks the next button

**Status:** Implemented for JobPilot's own browser (fills started in JobPilot, by a saved search, Telegram or an assistant). Not yet in the Chrome extension.
**Code:** `packages/step-chooser`, `packages/browser-prefill/src/stagehand-navigate.ts`, migration 038 (agent `navigator`).

Fixed rules choose almost every button. When they find no single Apply or Next button, the user's own AI may pick one.

## Which key it uses

The one saved under Account → *Your own AI key* ([own-ai-key.md](own-ai-key.md)), with any provider on that list. There is no separate key or setting.

- Without a working key of the user's own, nothing changes: the platform's model (`JOBPILOT_LLM_*`) is never used instead.
- So it needs `JOBPILOT_OWN_AI_KEYS=true`. Picks count toward the user's own daily cap (`JOBPILOT_OWN_AI_DAILY_CALLS`) as well as the 50 a day below.
- The *Step chooser* agent switch turns it off without removing the key.

## What happens on a page

1. Code lists up to 30 visible buttons (for a job page, also Apply-like links) and drops any that could send, pay, delete, sign in, upload or go back (`UNSAFE`). A form page with a sending button is the last page: the model is not asked.
2. The provider gets the button texts, the heading near them, the page heading and the form's question labels. The user's facts and saved answers are blanked out first.
3. It returns one number, or 0 for none.
4. The button is used only if it is still visible with the same text. The same holds as for every click apply: nothing the page tries to send gets out ([remote-apply.md](remote-apply.md) §3a).
5. The review says which button was chosen.

An error, a 10-second timeout or the 51st pick of the day means "none": the fill stops where it would have stopped before.

## Limits

- The unsafe-word list is mainly English. On a page in another language the network hold is the protection, not the list.
- An approved submit walks the form again, so it may ask again. A different pick gives a different fill, which is not submitted.
- A page that shows the user's details in a changed form (initials, a nickname) is not caught by the blanking.
- Tested against fakes only: no live call to a provider has been made.
