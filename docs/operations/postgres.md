# PostgreSQL (with pgvector and pg_trgm)

PostgreSQL is JobPilot's production database (ADR-0005). It replaces the single SQLite file of ADR-0002. It comes
with two extensions that the app uses from the start:

| Extension | What JobPilot uses it for |
| --- | --- |
| **pgvector** 0.8 | Meaning search. The `job_vectors` table keeps each job's embedding with an HNSW index (cosine distance), so "nearest jobs to this CV" is an index lookup instead of a scan. It is used when vector search is on (docs/features/hybrid-search.md). |
| **pg_trgm** | Keyword search. GIN trigram indexes on `lower(title)`, `lower(company)`, `lower(description)` and `lower(location)` make the job search's `LIKE '%word%'` use an index. On SQLite this job is done by the FTS5 `job_search` table. |

SQLite still works for development and for tests, with no setup. The app picks a database like this
(`packages/persistence/src/open-database.ts`):

| Setting | Database |
| --- | --- |
| `DATABASE_URL` set | PostgreSQL |
| `JOBPILOT_DATABASE=sqlite` | SQLite, even if `DATABASE_URL` is set |
| Neither, `NODE_ENV=production` | Refuses to start: production needs PostgreSQL |
| Neither, development | SQLite file at `JOBPILOT_DB_PATH` (default `./.data/jobpilot.sqlite`) |

`JOBPILOT_DB_POOL_SIZE` sets how many connections each process keeps (default 10). The total of all processes must
stay under the server's `max_connections`. In `deploy/compose.production.yml` that is 20 (API) + 12 (AI worker) +
10 + 10 (other workers) + the collector and backups, under a limit of 150.

## Local development

On Fedora, podman is already installed (`sudo dnf install podman` if not). Docker works the same way.

```bash
pnpm db:up          # starts pgvector/pgvector:0.8.2-pg18-trixie on 127.0.0.1:5432 and prints DATABASE_URL
# put DATABASE_URL=postgres://jobpilot:jobpilot_local_only@127.0.0.1:5432/jobpilot in .env
pnpm dev            # the API creates the schema on first start
pnpm db:down        # stop; data stays in the jobpilot-pg volume
pnpm db:reset       # delete the local database
```

If SELinux blocks the volume on Fedora, the named volume above avoids it. A bind mount would need the `:Z` option.
The credentials are for your own machine only.

## Tests

SQLite is the default for `pnpm test`. To run the same tests on PostgreSQL:

```bash
pnpm db:up
export JOBPILOT_TEST_POSTGRES=postgres://jobpilot:jobpilot_local_only@127.0.0.1:5432/postgres
pnpm test:postgres             # schema parity, adapter + pgvector + trigram tests, every test that starts the API
pnpm test:postgres --browser   # also the Chrome tests, including the full journey
```

Each test gets its own database, cloned in about 50 ms from a template that holds the full schema
(`tests/support/test-postgres.ts`). The database is dropped when the test ends. CI runs `pnpm test:postgres` in the
`postgres-integration` job on the same pgvector image as production.

## Schema

- `packages/persistence/postgres/001_schema.sql` is the full schema, the same as SQLite after migration 049. It
  records versions 1 to 49 as applied.
- Every later change is a **pair**: `packages/persistence/migrations/NNN_name.sql` for SQLite and
  `packages/persistence/postgres/NNN_name.sql` for PostgreSQL, with the same number.
  `tests/postgres-schema-parity.test.ts` fails if a PostgreSQL file is missing, or if tables, columns, NOT NULL rules
  or starter rows differ.
- The API runs pending migrations when it starts, under an advisory lock, so several processes can start together.
  `pnpm db:postgres:migrate` does the same by hand.
- Never edit `001_schema.sql` once a real database uses it. Add a numbered file instead.

### Changing the schema

1. Write the SQLite migration and register it in `sqlite-store.ts`, as before.
2. Write the same change for PostgreSQL in `packages/persistence/postgres/` with the same number. Use `BIGINT` for
   INTEGER, `DOUBLE PRECISION` for REAL, `BYTEA` for BLOB. Timestamps stay ISO text. Foreign keys are
   `DEFERRABLE INITIALLY IMMEDIATE`. End with `INSERT INTO schema_migrations (version, applied_at) VALUES (…)`.
3. Run `pnpm test` and `pnpm test:postgres`.

### How the app's SQL runs on both

The app writes one SQL text with `$1, $2` parameters. The adapters handle the differences:

- **SQLite** turns `$n` into `?`, removes `FOR UPDATE … SKIP LOCKED`, and stores booleans as 0/1.
- **PostgreSQL** binds booleans as 0/1 too, since the columns are integers in both. It reads `BIGINT` and `NUMERIC`
  as JavaScript numbers. It also gives each use of a parameter its own number, so `$1` used twice with different
  types works. Transactions are SERIALIZABLE and are retried on a serialization failure or deadlock.

## Moving an install from SQLite

This is done once, with the app stopped:

```bash
docker compose -f deploy/compose.production.yml stop api worker worker-ai worker-browser collector
docker compose -f deploy/compose.production.yml up -d postgres
docker compose -f deploy/compose.production.yml run --rm --no-deps \
  -e JOBPILOT_DB_PATH=/app/.data/jobpilot.sqlite api \
  node --experimental-strip-types --no-warnings scripts/copy-sqlite-to-postgres.ts
docker compose -f deploy/compose.production.yml up -d
```

`pnpm db:copy-to-postgres --from <file>` runs the same copy outside Docker. It:

- refuses a database that already has users;
- copies every table in one transaction, checking foreign keys at commit;
- compares row counts for every table and rolls everything back if one differs.

Search tables and meaning vectors are not copied. PostgreSQL uses trigram indexes, and the worker embeds jobs again
when vector search is on. Keep the SQLite file until you have checked the app. Going back means starting the old
setup on that file.

Measured on the 5,000-user simulator (1.2 million queue rows, 10,000 jobs): about 6 minutes on 2 cores.

## Backups

The backup service runs `pg_dump --format=custom`, which reads one consistent snapshot while the app keeps writing.
It checks that the dump reads back, then encrypts it with restic together with the CV files. The weekly drill
restores the dump into a scratch database, counts users and CVs, checks that every CV file is present, then drops
the scratch database (docs/operations/backups.md).
