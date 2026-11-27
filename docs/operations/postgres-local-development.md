# Local PostgreSQL development

## Why PostgreSQL first

M4 starts with PostgreSQL 18 in Docker so schema, constraints, transaction behavior and integration tests use the same database family intended for production. The Docker service is bound to loopback only and persists data in a named volume.

**Important current boundary:** M4.1 adds the PostgreSQL service, baseline schema, async driver primitive and CI integration. The HTTP API and existing domain services still use SQLite. Do not set the API to PostgreSQL until M4.2 has moved every SQLite-coupled service and route to the asynchronous persistence port.

## Start PostgreSQL

```bash
cp .env.example .env
pnpm db:postgres:up
docker compose ps postgres
pnpm db:postgres:migrate
pnpm test:postgres
```

The Compose service exposes PostgreSQL at 127.0.0.1:5432. PostgreSQL 18 stores its versioned data directory below /var/lib/postgresql, so the named volume is mounted at that parent path to preserve data and support future major-version upgrade workflows. Its first initialization automatically loads packages/persistence/postgres/001_baseline.sql; the migration command is safe to run again and reports that version 12 is already applied.

## Useful commands

```bash
pnpm db:postgres:logs
docker compose exec postgres pg_isready
docker compose exec postgres psql -U jobpilot -d jobpilot
pnpm db:postgres:down
```

The default credentials in .env.example are for a local throwaway development database only. Change them before exposing the service to another machine. Never commit .env, publish port 5432 publicly, or reuse the local password in staging or production.

To reset the local database, run:

```bash
docker compose down
docker volume rm jobpilot_jobpilot_postgres
pnpm db:postgres:up
```

This deletes the local PostgreSQL volume. Do not run it if the volume contains data you need.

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
