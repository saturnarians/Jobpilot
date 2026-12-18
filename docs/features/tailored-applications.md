# Tailored CV and cover letter for every application

Every application JobPilot prepares goes out with a CV and cover letter made for that job. There is no button: it happens whenever a form is filled, on every path (web, pipeline, Telegram, MCP) and, for the cover letter, in the Chrome extension. The job's page links both files so the user can always see exactly what was sent.

## Grounded, so no extra review step

Tailoring is **rules only** and **never writes a new claim**. Every sentence comes from the user's own material:

- **Source, in order:** the saved resume (typed, or filled from a CV); else the uploaded CV read on the fly, **only if it reads cleanly** (a name, at least two headings, work or education found). Otherwise the uploaded CV file is attached unchanged.
- **Profile details** fill only missing header fields (name, email, phone, location, LinkedIn, GitHub, website) and only from **confirmed** facts. Sensitive answers (salary, work authorisation, EEO) never appear.
- A cover letter **the user approved** for the job wins over the generated one.

The application itself keeps its existing gate: by default the user approves the filled form (approved submit, ADR-0003) before it is sent.

## What tailoring does (`packages/tailoring/src/tailor.ts`)

- **Relevance** = words from the job's title, description and requirement lines (stop words out, tech names like `node.js`, `c#`, `ci/cd` kept whole, light stemming so "services" matches "service"). Skills the posting names count most.
- **Experience:** roles keep their order (reverse-chronological). Inside each role the most relevant bullets come first; up to 5 for the three latest roles and 3 for older ones, always at least 2 per role.
- **Skills:** "Relevant to this role: …" first, then each group with matching skills first.
- **Projects:** top 3 by relevance (unrelated ones dropped). Certificates by relevance. Education and languages unchanged.
- **CV:** plain single-column PDF (what applicant tracking systems read best), named `<Name> CV.pdf`.
- **Cover letter:** greeting to the company's hiring team, the role, the summary's first sentence ("I am a full-stack engineer with…"), the two strongest bullets from different roles ("As Software Engineer at Paystack, I built…"), the matching skills, a closing line and the user's contact details.

Both are **deterministic**: the same resume and job always give the same files. The approved-submit run therefore sends exactly what the review run filled (the fill fingerprint compares the upload's file name and every typed value, including the letter).

## Where it is used

| Path | CV file | Cover letter |
|---|---|---|
| Server fill (web, pipeline, Telegram, MCP): `packages/composition/src/prefill-runtime.ts` | tailored PDF; the uploaded CV if tailoring is not possible | tailored, unless the user approved one |
| Chrome extension (`/fill-data`, one-click) | not attached (the extension does not fill file inputs) | tailored, unless the user approved one |
| Job page | link: `/api/v1/instant-apply/sessions/{id}/application-files/cv.pdf` | link: `…/application-files/cover-letter.txt`, the approved letter if there is one. Shown in full before Submit |

Both download routes are owner-only (covered by the tenant isolation sweep), `no-store`, `nosniff` and sandboxed.

## Settings

`JOBPILOT_TAILORED_APPLICATIONS=false` turns it off for the whole server (the uploaded CV and approved cover letters only, as before). On by default.

## Trade-offs

- **Rules, not AI:** free, private, instant and never invents anything; the trade-off is that wording is the user's own (reordered and selected), not rewritten for each job. AI rewording can be added later behind the same grounding checks.
- **Plain layout:** best for ATS parsing, plainer than a designed CV. Users who want their own design attached can remove their resume content; the uploaded file is then used.
- **The extension still does not attach files.** Supporting that is a separate change (fetching the PDF into the page's file input).

## Tests

`tests/tailoring.test.ts` (relevance words, ordering and trimming, nothing added, profile header and sensitive facts, the CV and letter text, sources and fallbacks, determinism, temp file cleanup) and `tests/tailored-applications.integration.test.ts` (real API: resume + confirmed fact + extracted job → the extension's cover letter, the CV download and its contents, same letter both ways, links on the job page). Cross-account access to the download routes is in `tests/tenant-isolation.integration.test.ts`.
