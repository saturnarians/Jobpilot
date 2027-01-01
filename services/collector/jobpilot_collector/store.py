from __future__ import annotations

import hashlib
import json
import sqlite3
from pathlib import Path
from typing import Iterable
from uuid import uuid4

from .db import DatabaseError, PostgresConnection, database_url, table_exists
from .models import NormalizedJob, SourcePolicy, dedupe_key, utc_now


class JobStore:
    """Jobs and sources, in the API's database: PostgreSQL when DATABASE_URL is set, else one SQLite file (db.py)."""

    def __init__(self, db_path: str, migrations_dir: str | Path | None = None, *, url: str | None = None):
        self.db_path = db_path
        if url:
            # PostgreSQL: the API creates and migrates the schema (postgres/001_schema.sql); the collector only uses it.
            self.connection = PostgresConnection(url)
            if not table_exists(self.connection, "job_sources"):
                self.connection.close()
                raise RuntimeError("Database has no JobPilot schema; start the API once (it migrates PostgreSQL).")
            return
        self.connection = sqlite3.connect(db_path, timeout=5)
        self.connection.row_factory = sqlite3.Row
        self.connection.execute("PRAGMA foreign_keys = ON")
        self.connection.execute("PRAGMA busy_timeout = 5000")
        # The API owns migrations (packages/persistence/src/sqlite-store.ts applies each one exactly once). Re-running
        # its files here would repeat one-off ALTER TABLE statements and crash on an existing database, so the
        # collector creates the schema only for a brand-new database (every gated file records its own version).
        fresh = self.connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='job_sources'").fetchone() is None
        if migrations_dir and fresh:
            root = Path(migrations_dir)
            for migration in sorted(root.glob("*.sql")):
                self.connection.executescript(migration.read_text(encoding="utf-8"))
        if fresh and not migrations_dir:
            raise RuntimeError("Database has no JobPilot schema; start the API once or pass migrations_dir.")
        if migrations_dir:  # Runs once: the file creates its table only when missing and records its version.
            company_details = self.connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='company_details'").fetchone()
            if company_details is None:
                self.connection.executescript((Path(migrations_dir) / "041_company_details.sql").read_text(encoding="utf-8"))
        job_columns = {row["name"] for row in self.connection.execute("PRAGMA table_info(jobs)").fetchall()}
        for name, definition in {"dedupe_key": "TEXT", "dedupe_rank": "INTEGER NOT NULL DEFAULT 1",
                                 # Pay range (pay.py); migration 024 adds the same columns on the API side.
                                 "pay_min": "REAL", "pay_max": "REAL", "pay_currency": "TEXT", "pay_period": "TEXT", "pay_source": "TEXT"}.items():
            if name not in job_columns:
                self.connection.execute(f"ALTER TABLE jobs ADD COLUMN {name} {definition}")
        self.connection.execute("CREATE INDEX IF NOT EXISTS jobs_dedupe_key_idx ON jobs(dedupe_key)")
        columns = {row["name"] for row in self.connection.execute("PRAGMA table_info(job_sources)").fetchall()}
        for name, definition in {
            "terms_url": "TEXT", "terms_reviewed_at": "TEXT",
            "min_interval_seconds": "INTEGER NOT NULL DEFAULT 300", "retention_days": "INTEGER NOT NULL DEFAULT 30",
            "max_response_bytes": "INTEGER NOT NULL DEFAULT 2000000", "max_records_per_response": "INTEGER NOT NULL DEFAULT 500",
        }.items():
            if name not in columns:
                self.connection.execute(f"ALTER TABLE job_sources ADD COLUMN {name} {definition}")
        self.connection.commit()

    def close(self) -> None:
        self.connection.close()

    def register_source(self, policy: SourcePolicy) -> None:
        now = utc_now()
        self.connection.execute(
            """INSERT INTO job_sources
            (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,
             max_requests_per_run,min_interval_seconds,retention_days,max_response_bytes,max_records_per_response,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET name=excluded.name, feed_url=excluded.feed_url,
            permission_basis=excluded.permission_basis, terms_url=excluded.terms_url,
            terms_reviewed_at=excluded.terms_reviewed_at, attribution=excluded.attribution,
            allowed_hosts_json=excluded.allowed_hosts_json,
            enabled=CASE WHEN job_sources.last_status='BLOCKED' THEN 0 ELSE excluded.enabled END,
            max_requests_per_run=excluded.max_requests_per_run, min_interval_seconds=excluded.min_interval_seconds,
            retention_days=excluded.retention_days, max_response_bytes=excluded.max_response_bytes,
            max_records_per_response=excluded.max_records_per_response, updated_at=excluded.updated_at""",
            (policy.source_id, policy.name, policy.feed_url, policy.permission_basis, policy.terms_url,
             policy.terms_reviewed_at, policy.attribution, json.dumps(policy.allowed_hosts), int(policy.enabled),
             policy.max_requests_per_run, policy.min_interval_seconds, policy.retention_days,
             policy.max_response_bytes, policy.max_records_per_response, now, now),
        )
        self.connection.commit()

    def source_state(self, source_id: str):
        return self.connection.execute("SELECT * FROM job_sources WHERE id = ?", (source_id,)).fetchone()

    def update_source_state(self, source_id: str, *, status: str, fetched_at: str | None = None,
                            etag: str | None = None, last_modified: str | None = None,
                            next_allowed_at: str | None = None, error: str | None = None,
                            http_status: int | None = None) -> None:
        self.connection.execute(
            """UPDATE job_sources SET last_status=?, last_fetched_at=COALESCE(?,last_fetched_at),
            etag=COALESCE(?,etag), last_modified=COALESCE(?,last_modified), next_allowed_at=?,
            last_error=?, requests_used=requests_used+1, updated_at=? WHERE id=?""",
            (status, fetched_at, etag, last_modified, next_allowed_at, error, utc_now(), source_id),
        )
        self.connection.commit()

    def save_jobs(self, source_id: str, jobs: Iterable[NormalizedJob], *, dedupe_rank: int = 1) -> tuple[int, int]:
        """`dedupe_rank` 0 = the employer's own board, 1 = an aggregator; the listing prefers the lower rank."""
        inserted = updated = 0
        now = utc_now()
        with self.connection:
            for job in jobs:
                current = self.connection.execute(
                    "SELECT id, content_hash FROM jobs WHERE source_id=? AND external_id=?",
                    (source_id, job.external_id),
                ).fetchone()
                if current is None:
                    job_id = hashlib.sha256(f"{source_id}\0{job.external_id}".encode()).hexdigest()
                    self.connection.execute(
                        """INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,
                        apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,active,dedupe_key,dedupe_rank,
                        pay_min,pay_max,pay_currency,pay_period,pay_source)
                        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?)""",
                        (job_id, source_id, job.external_id, job.title, job.company, job.location, job.work_mode,
                         job.description, job.apply_url, job.source_url, job.posted_at, now, now, job.content_hash,
                         dedupe_key(job.company, job.title), dedupe_rank,
                         job.pay_min, job.pay_max, job.pay_currency, job.pay_period, job.pay_source),
                    )
                    inserted += 1
                else:
                    self.connection.execute(
                        """UPDATE jobs SET title=?,company=?,location=?,work_mode=?,description=?,apply_url=?,source_url=?,
                        posted_at=?,last_seen_at=?,content_hash=?,active=1,dedupe_key=?,dedupe_rank=?,
                        pay_min=?,pay_max=?,pay_currency=?,pay_period=?,pay_source=? WHERE id=?""",
                        (job.title, job.company, job.location, job.work_mode, job.description, job.apply_url,
                         job.source_url, job.posted_at, now, job.content_hash, dedupe_key(job.company, job.title),
                         dedupe_rank, job.pay_min, job.pay_max, job.pay_currency, job.pay_period, job.pay_source, current["id"]),
                    )
                    if current["content_hash"] != job.content_hash:
                        updated += 1
                if job.company_logo:
                    self.set_logo_url(source_id, job.company, job.company_logo)
        return inserted, updated

    def set_logo_url(self, source_id: str, company: str, url: str | None) -> None:
        """Remembers where a company's logo is. A new address is due for download; the old image stays until then."""
        if url:
            self.connection.execute(
                """INSERT INTO company_details (source_id, company, logo_url, logo_due_at) VALUES (?,?,?,?)
                ON CONFLICT (source_id, company) DO UPDATE SET logo_url=excluded.logo_url, logo_due_at=excluded.logo_due_at
                WHERE company_details.logo_url IS DISTINCT FROM excluded.logo_url""", (source_id, company, url, utc_now()))
        else:
            self.connection.execute(
                """UPDATE company_details SET logo_url=NULL, logo_due_at=NULL, logo_id=NULL, logo_type=NULL, logo_image=NULL
                WHERE source_id=? AND company=?""", (source_id, company))

    def expire_stale_jobs(self, source_id: str, retention_days: int) -> int:
        """Deactivate jobs unseen beyond the source's configured retention window."""
        from datetime import datetime, timedelta, timezone
        cutoff = (datetime.now(timezone.utc) - timedelta(days=retention_days)).isoformat(timespec="seconds")
        cursor = self.connection.execute(
            "UPDATE jobs SET active=0 WHERE source_id=? AND active=1 AND last_seen_at < ?",
            (source_id, cutoff),
        )
        self.connection.commit()
        return cursor.rowcount

    def record_heartbeat(self, instance: str, started_at: str, details: dict) -> bool:
        """Records that the collector is alive (docs/operations/monitoring.md). False if the API has not created
        the table yet (it applies migrations); monitoring must never stop collection."""
        try:
            self.connection.execute(
                """INSERT INTO service_heartbeats (service, instance, started_at, last_seen_at, details_json)
                VALUES ('collector', ?, ?, ?, ?)
                ON CONFLICT (service) DO UPDATE SET instance = excluded.instance, started_at = excluded.started_at,
                last_seen_at = excluded.last_seen_at, details_json = excluded.details_json""",
                (instance, started_at, utc_now(), json.dumps(details)[:4000]),
            )
            self.connection.commit()
            return True
        except DatabaseError:
            self.connection.rollback()
            return False

    def record_run(self, source_id: str, *, started_at: str, status: str, http_status: int | None = None,
                   records_seen: int = 0, inserted: int = 0, updated: int = 0,
                   rejected: int = 0, error_code: str | None = None) -> None:
        self.connection.execute(
            """INSERT INTO job_source_runs
            (id,source_id,started_at,finished_at,status,http_status,records_seen,records_inserted,records_updated,records_rejected,error_code)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
            (str(uuid4()), source_id, started_at, utc_now(), status, http_status, records_seen,
             inserted, updated, rejected, error_code),
        )
        self.connection.commit()
