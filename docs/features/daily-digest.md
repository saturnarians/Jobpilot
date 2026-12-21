# Daily email

JobPilot finds, scores, prepares and fills jobs in the background ([pipeline](pipeline.md)), then waits for you. The daily email tells you that something is waiting.

- **When:** the worker checks every hour. A user gets an email when it has been at least a day since the last one and something arrived since then: jobs added to the queue (`QUEUED` or `READY`), or forms filled and waiting for review or answers (`READY_FOR_REVIEW`, `NEEDS_USER_INPUT`). Nothing new, no email.
- **Who:** verified email addresses only, not suspended, with the email switched on. It is on by default.
- **What:** counts only ("3 new matches and 1 form ready for you"), a link to the Queue and a link to the setting. No job titles, companies or personal details.
- **Switch:** Automation → Email, or the box in [first-run setup](onboarding.md) step 3. `GET`/`PUT /api/v1/daily-digest` `{ enabled }`. Stored in `daily_digests` (no row means on).
- **Delivery:** the same email setup as account emails ([email](../operations/email.md)): SMTP renders it here; the webhook adapter sends the template `jobpilot-daily-digest` with `to`, `link`, `settingsLink`, `matches` and `forms`, which that service must know. Without email configured the worker skips it. A failed send is retried on the next hourly check.
