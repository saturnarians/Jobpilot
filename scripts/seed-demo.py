"""Idempotently seed synthetic demo jobs into an already-migrated local database."""
import os
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

DB_PATH = os.environ.get("JOBPILOT_DB_PATH", "./.data/jobpilot.sqlite")
NOW = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
SOURCE_ID = "jobpilot-local-demo"
JOBS = [
    ("demo-fe-001", "Frontend Developer (Demo)", "Northstar Labs (Demo)", "Remote — Nigeria", "REMOTE", "JavaScript, TypeScript, React, accessibility, REST APIs"),
    ("demo-ba-002", "Graduate Business Analyst (Demo)", "Cedar Digital (Demo)", "Lagos, Nigeria", "HYBRID", "requirements analysis, Excel, SQL, documentation, stakeholder communication"),
    ("demo-cs-003", "Customer Success Associate (Demo)", "OrbitDesk (Demo)", "Remote — Africa", "REMOTE", "customer support, communication, CRM, troubleshooting, onboarding"),
    ("demo-hr-004", "People Operations Trainee (Demo)", "Brightpath Systems (Demo)", "Lagos, Nigeria", "ONSITE", "HR operations, confidentiality, spreadsheets, onboarding, policy documentation"),
    ("demo-py-005", "Junior Python Developer (Demo)", "Maple Stack (Demo)", "Remote — Global", "REMOTE", "Python, HTTP APIs, testing, Git, SQL"),
    ("demo-ops-006", "Operations Intern (Demo)", "Harborline Group (Demo)", "Abuja, Nigeria", "HYBRID", "operations, reporting, process improvement, research, communication"),
]

def main():
    path = Path(DB_PATH).expanduser()
    if not path.exists():
        raise SystemExit(f"Database does not exist: {path}. Start the API first.")
    db = sqlite3.connect(path, timeout=10)
    db.execute("PRAGMA foreign_keys = ON")
    try:
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not {"job_sources", "jobs"} <= tables:
            raise SystemExit("Job tables missing; wait for API migrations and /ready first.")
        db.execute("""INSERT INTO job_sources
          (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,
           allowed_hosts_json,enabled,max_requests_per_run,min_interval_seconds,retention_days,
           max_response_bytes,max_records_per_response,last_status,created_at,updated_at)
          VALUES (?,?,?,?,NULL,NULL,?,'[]',0,1,0,3650,1000,100,'DEMO_FIXTURE',?,?)
          ON CONFLICT(id) DO UPDATE SET enabled=0,updated_at=excluded.updated_at""",
          (SOURCE_ID, "JobPilot synthetic local demo data", "https://demo.invalid/jobs.json",
           "Synthetic fixtures only; no external collection or redistribution.",
           "Synthetic fixture data only; not a real job source.", NOW, NOW))
        for job_id,title,company,location,mode,skills in JOBS:
            description = "DEMO DATA — not a real vacancy. Use only to test matching and preparation. Skills mentioned: " + skills + "."
            db.execute("""INSERT INTO jobs
              (id,source_id,external_id,title,company,location,work_mode,description,apply_url,
               source_url,posted_at,first_seen_at,last_seen_at,content_hash,active)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)
              ON CONFLICT(source_id,external_id) DO UPDATE SET title=excluded.title,
               company=excluded.company,location=excluded.location,work_mode=excluded.work_mode,
               description=excluded.description,apply_url=excluded.apply_url,source_url=excluded.source_url,
               last_seen_at=excluded.last_seen_at,content_hash=excluded.content_hash,active=1""",
              (job_id,SOURCE_ID,job_id,title,company,location,mode,description,
               "https://example.com/demo-apply/" + job_id,
               "https://demo.invalid/listings/" + job_id,NOW,NOW,NOW,"demo-" + job_id))
        db.commit()
        print(f"Seeded {len(JOBS)} synthetic jobs into {path}; no external source was contacted.")
    finally:
        db.close()

if __name__ == "__main__":
    main()
