# Opportunities

Scholarships, grants and fellowships that are open now, at **/opportunities** (in the sidebar after Find jobs). Each
listing shows its deadline, funding, who can apply, the application fee, what the program says about AI, and a
checklist of what to send. The Overview's **Closing soon** card shows the next 3 deadlines.

## Your words

Many programs refuse applications written with AI, or ask you to say if you used it. So JobPilot **never drafts,
rewrites, fills or submits** anything for an opportunity. This is built in, not a setting:

- `packages/opportunities` and its routes and pages import nothing that drafts, fills or submits. There is no route that
  writes text for an application. `tests/opportunities.test.ts` fails if either changes.
- Each listing shows the program's **AI rule**: *not allowed*, *allowed if you say so*, *allowed*, or *not stated*. When
  it is not stated, the page says to assume it is not allowed.

What JobPilot does do: finds open programs, tracks their deadlines, and lists what each one asks for.

## Where listings come from

Only **official program pages**, the funder's or university's own site:

| Who adds it | Who sees it |
|---|---|
| An admin ("Share with everyone") | Everyone |
| Any user | Only that user; it goes with their account export and deletion |

Left out on purpose:

- **Scholarship aggregator sites** rewrite other organisations' listings. Copying them risks their terms, and their
  copy can be out of date. Use them to *find* a program, then add its official page.
- **Grants.gov** has a free official API. Its grants for individuals, though, are almost all for US citizens, so it
  adds little for a Nigeria-first launch. It is a candidate source for later.
- No open scholarship database was found (checked 2027-01-01).

### Pasting a program page

1. Paste the link and press **Read page**. The page is fetched like a pasted job link: https only, public addresses
   only, size and time limits. Social networks and job boards are refused.
2. JobPilot reads the page with **rules, not AI** (`packages/opportunities/src/page-reader.ts`):
   - **Name and provider:** from the page's title and site name.
   - **Deadline:** the earliest future date in a sentence about a deadline. "Rolling basis" counts as rolling. Dates
     can be written three ways:
     - **Month as a word** ("15 March 2027", "March 15, 2027") or **year first** (2027-03-15): read as is.
     - **Numbers only, one possible reading** (25/03/2027, 12/31/2027; 25 and 31 can't be months): read as is.
     - **Numbers only, two possible readings** (03/04/2027 is 3 April day first, or March 4 month first): filled in
       by the site's convention and flagged on the form ("could be 3 April 2027 or 4 March 2027"). .gov, .edu, .mil,
       .us and .ph sites are month first; every other site, including .gov.ng and .ac.uk, is day first. You confirm
       or change the date before saving.
   - **Fee:** "no application fee" means none; "application fee" means there is one.
   - **AI rule:** only an explicit statement counts.
   - **Level:** only when the page names exactly one.
   - **Requirements:** from known phrases (personal statement, references, transcripts, IELTS and so on).
3. Nothing is saved yet. The form shows every field, and says what the page didn't state. You check each one against
   the page, then save.

A listing must have a deadline or be marked rolling: an unknown deadline is never saved. A past deadline is refused.

## Deadlines

Only open listings are shown: those with a deadline of today or later, or rolling ones. No job removes expired rows;
the query leaves them out, so a listing can't stay up a day too long. Sorting is soonest first, with rolling ones last.
Dates are compared in UTC.

## On the page

- **Filters:** search (name, provider, countries), type, closing within 7/30/90 days, no application fee, saved only.
- **Make these my defaults** stores the types and the fee filter.
- **Warn me** sets how many days ahead the Closing soon card looks (7, 14 or 30).
- **Save** stars a listing. **Remove** deletes your own listing; admins can also remove shared ones.

**Closing soon card:** your saved listings inside the warning window come first, then shared ones that match your
defaults, up to 3 in all. The card is hidden when there are none.

## API

| Route | What it does |
|---|---|
| `GET /api/v1/opportunities?kinds=&within=&noFee=1&saved=1&q=` | Open listings |
| `GET /api/v1/opportunities/closing-soon` | The card's list |
| `GET/PUT /api/v1/opportunities/preferences` | Defaults: `{ kinds, noFeeOnly, warnDays }` |
| `POST /api/v1/opportunities/read` `{ url }` | A draft from the page; saves nothing (30 an hour) |
| `POST /api/v1/opportunities` | Save a checked listing (60 a day); `share: true` is for admins only |
| `PUT/DELETE /api/v1/opportunities/:id/save` | Save or unsave |
| `GET/DELETE /api/v1/opportunities/:id` | One listing; remove your own (admins: shared too) |

An admin working in someone's account (support access) acts as that user, so they can't share from there.

**Tables** (migration 050, SQLite and PostgreSQL): `opportunities`, `opportunity_saves` and `opportunity_preferences`.

## Next (PR 2)

- An eligibility check against your resume: met, not met or unclear, with reasons. Hard rules like citizenship and
  level come first; meaning search ranks the rest.
- A weekly plan of how many jobs and opportunities to apply to, built from real listings only.
- **Check again:** re-read a listing's page when its next cycle opens.
