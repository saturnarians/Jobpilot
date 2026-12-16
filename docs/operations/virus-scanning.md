# Virus scanning for CV uploads

Every CV is scanned **before** it is written to the CV folder. In production, JobPilot stores a CV only when a scanner says it is clean. If the scanner is down or doesn't answer, the upload is refused ("try again in a minute"); it is never stored unscanned. That's the safe default for files people upload and the server parses.

## How it works

Word files are then converted to PDF and the PDF is scanned the same way before anything is stored (docs/features/cv-files.md).

```
upload ──► API checks type and size (PDF/DOCX/DOC, ≤ 5 MB)
            │
            ├─► clamd (container "clamav", port 3310 on the private network)
            │      stream: OK              → stored, scan_status CLEAN
            │      stream: <name> FOUND    → refused (INFECTED), nothing written
            │      no answer / error       → refused (SCANNER_UNAVAILABLE), nothing written
            ▼
          CV folder (0600 files) + cv_documents row
```

- **clamd** (default in `deploy/compose.production.yml`): the official `clamav/clamav:1.5` image with two changes (`deploy/clamav/Dockerfile`). Signatures stay loaded and update daily (freshclam), so a scan takes milliseconds. JobPilot talks to it with clamd's `INSTREAM` command (`packages/storage/src/virus-scanner.ts`, no npm dependency).
- **clamscan** (fallback when `JOBPILOT_CLAMAV_HOST` is empty in production): the ClamAV command line on the same machine. It loads every signature for each file, so about 20 s and 1 GB per upload. Only for very low volume.
- **Development:** no scanner unless you set `JOBPILOT_CLAMAV_HOST`; uploads are marked `UNSCANNED_DEV`.

## Memory: the real cost

ClamAV's own guidance is at least **3 GiB of RAM** for the server running it. JobPilot sets `ConcurrentDatabaseReload no`, so clamd keeps one copy of the signatures during the daily reload instead of two. Measured in CI: **about 955 MiB** once signatures are loaded. The container cap `CLAMAV_MEMORY_LIMIT` (default 2g) leaves headroom for the daily reload and signature growth. Trade-off: scans wait during the reload, usually under a minute.

| Server | Fits? |
|---|---|
| 2 GB | Not with the API, worker and Chromium. Use a 4 GB server, or run clamd on another machine and point `JOBPILOT_CLAMAV_HOST` at it over a private network (never the public internet: clamd has no authentication). |
| 4 GB | Yes, with 1 form-filling browser (`JOBPILOT_PREFILL_CONCURRENCY=1`). |
| 8 GB | Comfortably, with monitoring. |

## After a start

clamd needs 1–2 minutes to load signatures. Until then `pnpm admin status` shows `scanner DOWN`, `pnpm doctor` fails the "Virus scanner" check, and uploads are refused. The `JobPilotModuleDown` alert fires only if it stays down for 3 minutes.

## Check it yourself

```bash
docker compose -f deploy/compose.production.yml --env-file deploy/.env.production ps clamav    # (healthy)
docker compose -f deploy/compose.production.yml --env-file deploy/.env.production exec api \
  node --experimental-strip-types apps/admin-cli/src/main.ts status | grep scanner
```

CI (`scanner-and-backups` workflow, also weekly) builds the image, waits until it's healthy, and checks through JobPilot's client that the EICAR test file is detected, an ordinary file is clean, and an unreachable scanner gives no verdict.

## Settings

`JOBPILOT_CLAMAV_HOST`, `JOBPILOT_CLAMAV_PORT` (3310), `JOBPILOT_CLAMAV_TIMEOUT_MS` (30000), `CLAMAV_MEMORY_LIMIT` (2g). See `.env.example`.
