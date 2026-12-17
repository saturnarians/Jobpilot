# CV files: PDF, DOCX and DOC, with a PDF for every application

When a resume is saved (or the CV reads cleanly), applications attach a CV tailored to the job instead (docs/features/tailored-applications.md); the uploaded file is the fallback.

Users upload their CV on **Resume → Your CV files** as a PDF, a Word file (.docx) or an older Word file (.doc), up to 5 MB. Word files are turned into a PDF at upload. The PDF is what users download and what JobPilot attaches to applications (server fills from Telegram and the pipeline, and anything else that uses `CvStorageService.copyForUpload`), so the layout is the same on every job site. The original stays available as "Download original".

## How an upload is handled

1. **Type.** From the browser's type, else from the file name (some browsers send Word files as `application/octet-stream` or untyped), then checked against the bytes: `%PDF-` for PDF, a real Word package (`[Content_Types].xml` + `word/document.xml`, size and path checks) for DOCX, an OLE2 file with a `WordDocument` stream for DOC (old Excel or PowerPoint files are refused).
2. **Virus scan** of the original (docs/operations/virus-scanning.md). Production fails closed.
3. **Conversion** (Word only) in Gotenberg, then a check that the answer is a real PDF under 15 MB.
4. **Virus scan of the PDF**: it came out of a program that just parsed an untrusted file.
5. **Store** both files (`0600`, random names) and one `cv_documents` row with `pdf_storage_key` (migration 040).

Nothing is stored unless every step succeeds.

## The converter

[Gotenberg](https://gotenberg.dev) (MIT): LibreOffice behind a small HTTP API, `gotenberg/gotenberg:9`, in `deploy/compose.production.yml`.

- LibreOffice parsing an untrusted `.doc` is the riskiest step, so it never runs in the API's process or container. Gotenberg sits alone on the `converter` network, which is `internal: true` (no internet), and only the API joins it.
- Only the LibreOffice route is used. Chromium routes and webhooks are switched off; the API sends the file itself and nothing else (never `downloadFrom`, never a webhook URL) and renames it to `cv.docx`/`cv.doc`, so the user's file name never reaches the converter.
- 60-second API timeout, 6 MB body limit, 1 GB memory cap (`GOTENBERG_MEMORY_LIMIT`), no capabilities, `no-new-privileges`.
- Not yet `read_only`: LibreOffice writes a profile under its home folder. Try `read_only: true` with tmpfs mounts for `/tmp` and `/home/gotenberg` during the production rehearsal.
- Gotenberg's own docs ask that the host kernel be kept patched (CVE-2026-31431, AF_ALG sockets).

Setting: `JOBPILOT_GOTENBERG_URL` (the compose file sets `http://gotenberg:3000`). Plain `http` only to a service name or private address. The status page and `pnpm doctor` report it as the `converter` component.

| Situation | PDF upload | Word upload |
|---|---|---|
| Converter answering | stored | stored with a PDF copy |
| Converter down (production) | stored | refused, `503 CONVERTER_UNAVAILABLE`: "try again, or upload a PDF" |
| No converter configured, production | stored | refused, `503 CONVERTER_UNAVAILABLE` |
| No converter configured, development | stored | stored without a PDF copy; applications attach the original |
| Damaged or password-protected Word file | | refused, `422 CONVERSION_FAILED`: "save it as a PDF and upload that" |

## API

| Method | Path | Result |
|---|---|---|
| POST | `/api/v1/profile/cv` | body = the file; `x-file-name` = URL-encoded name; `content-type` optional. `201` with `pdfAvailable`, `pdfName` |
| GET | `/api/v1/profile/cv` | the user's files, each with `pdfAvailable` and `pdfName` (no storage keys) |
| GET | `/api/v1/profile/cv/{id}/download` | the PDF (`?format=original` for the upload as it was). `attachment`, `no-store`, `nosniff`, sandboxed. `404` for anyone else's file, `409 PDF_UNAVAILABLE` for a Word file without a PDF copy |
| DELETE | `/api/v1/profile/cv/{id}` | removes the original and the PDF |

Production only hands out files that passed the scan. Account deletion removes PDF copies too; the account export includes the originals (the PDF can be made again from them).

## Trade-offs

- **Fidelity.** LibreOffice renders most CVs well, but fonts that are not installed in the image are substituted, and complex Word layouts can shift. Users see the PDF before applying (Download PDF), and can upload their own PDF instead.
- **Cost.** One more container (~1.3 GB image, ~300-500 MB RAM while converting). On a 4 GB server with ClamAV (~1 GB) this still fits; the memory cap keeps a bad file from starving the API.
- **Why not convert in the browser or in Node?** No open-source library renders DOCX to PDF faithfully without LibreOffice or a browser, and `.doc` needs LibreOffice anyway.

## Tests

`tests/cv-files.test.ts` (types and signatures, Word → PDF with both scans, .doc, PDFs untouched, production without a converter, failures store nothing, infected PDF, account deletion, the Gotenberg client and its setting) and `tests/cv-files-api.integration.test.ts` (real API with a stand-in Gotenberg: untyped Word upload, PDF and original downloads with their headers, owner only, signed out, refused type, the resume page).
