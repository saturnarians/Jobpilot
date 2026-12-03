# Local PostgreSQL development

**Deferred.** JobPilot runs on SQLite (ADR-0002). PostgreSQL is a future-scale upgrade; the local Compose service was removed. Use this only to check PostgreSQL compatibility, the same way CI's `postgres-integration` job does.

## Throwaway PostgreSQL check

```bash
docker run -d --rm --name jobpilot-pg -e POSTGRES_DB=jobpilot -e POSTGRES_USER=jobpilot \
  -e POSTGRES_PASSWORD=jobpilot_local_only -p 127.0.0.1:55432:5432 postgres:18-alpine
docker exec jobpilot-pg pg_isready -U jobpilot -d jobpilot   # repeat until ready
export DATABASE_URL=postgres://jobpilot:jobpilot_local_only@127.0.0.1:55432/jobpilot
pnpm db:postgres:migrate
pnpm test:postgres
docker stop jobpilot-pg   # --rm deletes the container and its data
```

The container binds to loopback only and keeps no volume. These credentials are for a disposable local database only; never reuse them in staging or production. `test:postgres` skips when `DATABASE_URL` is unset.

## Schema and migration policy

- The baseline schema ports the final SQLite schema through migration 012.
- SQLite table-rebuild migrations 009 and 011 are represented directly by the final generated_materials table definition.
- Future PostgreSQL changes must be additive, versioned migrations 013 and later.
- Never edit the baseline after it has been used outside a disposable local database. Add a forward migration instead.
- Before any production cutover, rehearse a SQLite export/import, verify row counts and checksums, validate tenant ownership and foreign keys, and prove rollback.

## M4 sequence

1. **M4.1 — Foundation (complete):** Docker PostgreSQL, baseline schema, async Postgres.js adapter primitive and CI integration.
2. **M4.2a — Port foundation (implemented):** shared async DatabasePort contract and PostgreSQL/SQLite adapters.
3. **M4.2b — Application adapter (next):** migrate identity, profiles, applications, outcomes, Instant Apply, execution settings, CV metadata and API route queries. Keep SQLite only as a supported test adapter if it remains useful.
3. **M4.3 — Reliability:** durable workers, queue leases/retries, shared private object storage, backup/restore and concurrency tests.
4. **M4.4 — Product consistency:** migrate feed-job preparation to explicit candidate profiles and generation consent; complete security review and representative load testing.

PostgreSQL is not considered the active application database until M4.2 and its full integration suite pass.
