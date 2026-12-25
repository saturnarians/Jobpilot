# Tailored CV and cover letter for every application

Every application JobPilot prepares goes out with a CV and cover letter made for that job. There is no button: it happens whenever a form is filled, on every path (web, pipeline, Telegram, MCP) and, for the cover letter, in the Chrome extension. The job's page links both files so the user can always see exactly what was sent.

## Grounded, so no extra review step

Rules choose and order the user's own material; AI may then word the chosen points better. Neither **ever writes a new claim**:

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

## AI wording (`packages/composition/src/cv-rewording.ts`)

When a form is filled, the chosen experience and project points go to the Tailor model (OpenRouter or whichever is configured, [LLM strategy](../llm-strategy.md)) in one call, with the job's title and description. "Was responsible for building APIs with Node.js" can become "Built APIs with Node.js".

- **Checked word by word** (`sameClaim` in `packages/generation/src/reword-points.ts`): every meaningful word and number must still be there and none may be new. Only grammar words and a few verbs of the same meaning may change. Word order must stay when it carries the claim ("from AWS to GCP", "replaced Java with Go", two numbers, "helped", "we", "not"). A point that fails keeps the user's own words.
- **Only with AI generation on** in the user's settings, and it counts toward the daily AI budget. Off, no model, an error or a 30-second wait: the user's own words.
- **Stored** (`cv_rewordings`, one row per CV points and job), including when nothing changed, so the CV that was reviewed is the CV that is sent. Pages, downloads and the extension reuse the stored wording and never call the model.
- The summary, skills, names and dates are never sent for rewording.

Both files are **stable**: the same resume and job always give the same files. The approved-submit run therefore sends exactly what the review run filled (the fill fingerprint compares the upload's file name and every typed value, including the letter).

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

- **A strict check over free rewriting:** the wording gets cleaner, but it cannot add the job's keywords or a stronger claim, so many points stay as they were. The check compares words, not meaning.
- **Plain layout:** best for ATS parsing, plainer than a designed CV. Users who want their own design attached can remove their resume content; the uploaded file is then used.
- **The extension still does not attach files.** Supporting that is a separate change (fetching the PDF into the page's file input).

## Tests

`tests/cv-rewording.test.ts` (what a rewording may and may not change, stored wording, fallbacks). `tests/tailoring.test.ts` (relevance words, ordering and trimming, nothing added, profile header and sensitive facts, the CV and letter text, sources and fallbacks, determinism, temp file cleanup) and `tests/tailored-applications.integration.test.ts` (real API: resume + confirmed fact + extracted job → the extension's cover letter, the CV download and its contents, same letter both ways, links on the job page). Cross-account access to the download routes is in `tests/tenant-isolation.integration.test.ts`.
