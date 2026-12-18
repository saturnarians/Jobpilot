# Fill the resume from a CV

On **Resume → CV files** (`/resume/cv`), each CV has **Fill my resume from this CV**. JobPilot reads the CV with simple rules (no AI; nothing leaves the server), shows what it found per section, and changes the resume only when the user presses **Apply**. The resume is the profile data JobPilot uses everywhere: it fills application forms (`resumeFillFields`) and is the evidence AI drafts may cite (`resumeEvidence`).

## Principles

- **The CV fills, it never silently overwrites.** Defaults: fill only empty details; add only entries the resume does not have. Replacing is an explicit choice per section.
- **Preview saves nothing.** Apply parses the CV again on the server (the browser's copy of the preview is never trusted) and saves with the resume version the user reviewed. If the resume changed meanwhile (another tab or device), apply is refused with `409` and the user reviews again.
- **Edits survive re-imports.** Uploading a newer CV and importing again adds the new job or skills; the user's own wording on existing entries stays.
- **What a CV does not hold stays untouched**: profile facts, saved screening answers, work authorisation, salary, everything outside the resume.

## Reading with AI (optional)

When an AI model is set up (the platform's `JOBPILOT_LLM_*` or the user's own key), the review screen offers **Read it again with AI**, which says the CV's text goes to the AI provider. Only that click sends it; the first preview, and the background reads used to tailor applications (`read()`), are always the rules.

- `ai-parse.ts` asks the model for a JSON Resume, copying text only. Every value not found in the CV text (letters and digits compared) is dropped, so the model cannot add a claim; dates, country codes and links are exempt because the model normalises them.
- CV lines whose words are mostly missing from the result are listed under "Lines not imported".
- Any failure (no model, budget, timeout, bad output) shows the rules read with a note. Each AI read counts once against the `CV_IMPORT` budget purpose.
- Apply saves the AI read the user reviewed, kept in memory for 30 minutes; after that (or an API restart) it refuses with 409 and saves nothing, so an unreviewed read is never saved.

## How a CV is read

1. **Text with its layout** (`services/brain/jobpilot_brain/cv_text.py`, Python), in **its own process** with a 768 MB memory ceiling and a 15-second timeout. The process gets no environment variables, so a hostile file cannot block the API or reach its keys.
   - **PDF**: [pdfminer.six](https://github.com/pdfminer/pdfminer.six) (MIT, pure Python) gives each character's position. Characters on the same baseline become a line; a wide gap becomes a separator. **Two-column layouts** are found by a vertical gutter that no body text crosses and are read column by column, under any full-width header. At most 6 pages.
   - **DOCX**: [Mammoth](https://github.com/mwilliamson/python-mammoth) (BSD-2), read from its document tree (never from HTML, so there is no markup to strip): paragraphs, list items (as bullets), headings (larger size), Word's "All caps" formatting, and table rows. Images dropped. If Mammoth finds fewer than 8 lines (text boxes, some templates), the PDF copy is read instead.
   - **DOC**: the PDF copy made at upload (docs/features/cv-files.md).
   - **Scans** (no text layer): refused with "upload the PDF or Word file you made it from"; there is no OCR.
2. **Sections by their headings** (`cv_parse.py`): Summary, Experience, Education, Skills, Projects, Certifications, Languages, with common variants ("Employment History", "Technical Skills", "Work Experience & Internships"). Headings JobPilot does not keep (References, Hobbies, Awards…) end the previous section, and so does any unknown heading set in the same type as the known ones. Lines above the first heading are the header.
3. **Fields by pattern**:
   - Header: name (first 2-5 word capitalised line, all-caps turned into title case), headline (the next short line), email, phone (10-15 digits, or `+` and 8+; year ranges are not phones), LinkedIn and GitHub profiles (anywhere), personal website (header only, so a project link is not mistaken for it), location ("City, Country", with the country turned into its ISO code).
   - Entries (work, education, projects) are split around date ranges and bullet runs. Dates like `Jan 2022`, `03/2021`, `2021-03`, `2020` and `Present/Current` become JSON Resume dates.
   - Work: job title found by job words (engineer, developer, intern, manager…), the other part is the employer; `Remote` or a "City, Country" segment is the location. Bullets are highlights; long sentences are the summary. A section with no bullet marks at all is split at each entry's date line instead: the short lines around it are title, employer and place, every other line a highlight.
   - Education: school by school words (university, college, institute, polytechnic…), degree (B.Sc., BEng, MSc, PhD, HND, OND, Diploma…), area after it, grade (GPA/CGPA, First Class, Second Class Upper, 2:1…), `Relevant coursework:` lists.
   - Skills: `Category: a, b, c` makes a group; plain lists go into "Skills".
   - Projects, certificates (name, issuer, date) and languages ("English (Native)", "French - Basic").
4. The result always passes `parseResume` (limits trimmed; an invalid section is dropped, never the whole CV). Lines that could not be placed, and the lines of sections JobPilot does not keep, are listed under "Lines not imported" on the review screen; it also warns when there are many or when no headings were found.

The approach follows the one [OpenResume](https://github.com/xitanggg/open-resume) describes, written fresh: OpenResume is AGPL-3.0, so none of its code is used.

## Merge choices (`merge.ts`)

| Section | Choices | Default |
|---|---|---|
| Name and contact details | Fill only empty details · Use the CV where it has a value · Keep mine | Fill |
| Work, education, skills, projects, certificates, languages | Add entries I do not have yet · Replace mine with the CV list · Keep mine | Add (Replace when the resume has none yet; Keep when the CV has none) |

"Already have" means the same company + title, school + degree, project, certificate or language, compared without case or punctuation. Skills merge by group: new keywords join the group of the same name. Profiles merge by network.

## API

| Method | Path | Body | Result |
|---|---|---|---|
| POST | `/api/v1/resume/import/preview` | `{ cvId }` | `{ source, version, current, proposed, sections, choices, report }`; saves nothing |
| POST | `/api/v1/resume/import/apply` | `{ cvId, version, choices }` | the saved resume; `409 CONFLICT` if the resume changed since the preview |

Errors: `404` not your CV; `422 NO_TEXT` (a scan), `UNREADABLE`, `NOTHING_FOUND`; `409 NEEDS_PDF` (a `.doc` without a PDF copy). Both routes share a limit of 30 an hour per user.

## Trade-offs

- **Rules, not AI**: free, private, the same answer every time, and fast. Weaker on designed CVs (icons for headings, text in images, unusual section names, tables used for layout). The review screen and "add, don't overwrite" defaults are the safety net; anything missed can be typed in the editor.
- **No OCR**: scanned CVs cannot be read. Tesseract could be added later, at the cost of a large dependency and slower imports.
- **English headings and month names** only for now.

## Tests

`tests/brain/test_cv.py` (`pnpm test:brain`): a full one-column CV field by field, heading and date variants, junk input never fails, two-column layout. `tests/cv-import.test.ts`: a two-column PDF, DOCX, scans, broken files and the timeout, merge rules (fill, add, replace, keep, re-import), review counts, and the service (preview saves nothing, apply re-parses and checks the version). `tests/cv-import-api.integration.test.ts`: upload → preview → apply over HTTP, owner only, stale preview refused, and the page script compiles.
