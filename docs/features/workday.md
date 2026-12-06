# Workday

Many large employers take applications through Workday (`<company>.wdN.myworkdayjobs.com`). Applying there needs **your own Workday account** for that employer, and the form is a multi-step wizard.

JobPilot never holds external logins, so it handles Workday one way only: **the extension fills it in your own Chrome, one step at a time, after you sign in yourself.** The server never opens Workday, and the pipeline's automatic form filling skips it (the dashboard queue says *"Workday: sign in and fill it with the extension"*).

## Applying

1. Open the job on the employer's Workday site, then click the JobPilot icon and choose **Capture**. Workday pages are built in the browser, so capturing from your Chrome works where pasting the link may not.
2. Approve your drafts for the job in JobPilot, as for any job.
3. On Workday, click **Apply**. Choose *Apply Manually* (Workday's resume autofill would overwrite your checked details with its own guesses). Sign in or create your account **yourself**.
4. On each step, click **Fill** in the JobPilot side panel, check every field, then press **Save and Continue** yourself.

## What Fill does on Workday

| Step | Fill |
|---|---|
| Sign in / Create account | **Nothing.** Any page with a visible password field is never filled, on every site. |
| My Information | Name, email, phone and address fields from your confirmed facts. Values are committed the way Workday expects (on blur). |
| Dropdowns, date pickers | Left for you. Workday's own controls are counted and listed ("2 dropdown(s) or date(s) on this step are yours to pick"). |
| My Experience | Plain fields that match your facts. Adding work-history entries is yours. |
| Application Questions | Questions with an approved screening answer for this job are filled. Others stay empty. |
| Voluntary Disclosures, Self Identify | **Nothing.** Equal-opportunity answers (gender, ethnicity, disability, veteran status) are always yours. |
| Review, Submit | Nothing is ever clicked. You submit. |

Fill never overwrites a field that already has a value. It never clicks anything: not Save and Continue, not dropdowns, not Submit.

**Optional:** on a Workday page the side panel offers *Allow JobPilot on Workday sites*. Workday moves between steps without loading a new page, and Chrome's one-click access can lapse in between. Allowing `*.myworkdayjobs.com` and `*.myworkdaysite.com` once keeps Fill working on every step. You can remove it any time in `chrome://extensions`. Without it, click the JobPilot icon again on each step.

## Why Workday jobs aren't collected

The collector only uses official feeds with permitted terms ([job sources](job-sources.md)).

- **Official APIs:** Workday's Recruiting APIs belong to each employer's own Workday tenant, behind OAuth and integration-account permissions. They aren't available to a third party like JobPilot.
- **Public career sites:** these are backed by an undocumented internal endpoint (`/wday/cxs/…`). Several commercial scrapers use it, but there are no terms permitting it.

So Workday jobs reach you through the aggregators JobPilot already reads, or when you capture one with the extension. Reviewed 2026-12-06. Revisit if Workday publishes a public postings feed.
