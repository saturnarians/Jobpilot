from __future__ import annotations

import os
import sys
from pathlib import Path
from urllib.parse import urlparse

from .models import CollectionError, SourcePolicy
from .runner import Collector
from .store import JobStore
from .db import database_url


def main() -> int:
    feed_url = os.environ.get("JOBPILOT_FEED_URL", "").strip()
    source_id = os.environ.get("JOBPILOT_FEED_SOURCE_ID", "").strip()
    if not feed_url or not source_id:
        print("Set JOBPILOT_FEED_URL and JOBPILOT_FEED_SOURCE_ID. Collection is never enabled implicitly.", file=sys.stderr)
        return 2
    allowed_hosts = tuple(host.strip().lower() for host in os.environ.get("JOBPILOT_FEED_ALLOWED_HOSTS", "").split(",") if host.strip())
    if not allowed_hosts:
        print("Set JOBPILOT_FEED_ALLOWED_HOSTS to an explicit comma-separated host allowlist.", file=sys.stderr)
        return 2
    parsed = urlparse(feed_url)
    if parsed.hostname and parsed.hostname.lower() not in allowed_hosts:
        print("The feed host must be included in JOBPILOT_FEED_ALLOWED_HOSTS.", file=sys.stderr)
        return 2
    policy = SourcePolicy(
        source_id=source_id,
        name=os.environ.get("JOBPILOT_FEED_NAME", source_id),
        feed_url=feed_url,
        permission_basis=os.environ.get("JOBPILOT_FEED_PERMISSION_BASIS", "").strip(),
        attribution=os.environ.get("JOBPILOT_FEED_ATTRIBUTION", "").strip(),
        allowed_hosts=allowed_hosts,
        terms_url=os.environ.get("JOBPILOT_FEED_TERMS_URL", "").strip() or None,
        terms_reviewed_at=os.environ.get("JOBPILOT_FEED_TERMS_REVIEWED_AT", "").strip() or None,
        enabled=os.environ.get("JOBPILOT_SOURCE_ENABLED", "false").lower() == "true",
        max_requests_per_run=int(os.environ.get("JOBPILOT_SOURCE_MAX_REQUESTS", "1")),
        min_interval_seconds=int(os.environ.get("JOBPILOT_SOURCE_MIN_INTERVAL_SECONDS", "300")),
        retention_days=int(os.environ.get("JOBPILOT_SOURCE_RETENTION_DAYS", "30")),
    )
    db_path = os.environ.get("JOBPILOT_DB_PATH", "./.data/jobpilot.sqlite")
    url = database_url()
    if db_path != ":memory:" and not url:
        Path(db_path).expanduser().resolve().parent.mkdir(parents=True, exist_ok=True)
    root = Path(__file__).resolve().parents[3]
    store = JobStore(db_path, root / "packages" / "persistence" / "migrations", url=url)
    try:
        result = Collector(store, allow_loopback_http=os.environ.get("JOBPILOT_ALLOW_LOOPBACK_HTTP") == "1").run_json_feed(policy)
        print(result)
        return 0 if result["status"] in {"SUCCESS", "NOT_MODIFIED", "DISABLED", "QUOTA_EXCEEDED"} else 1
    except CollectionError as exc:
        print({"error": exc.code, "message": str(exc)}, file=sys.stderr)
        return 1
    finally:
        store.close()


if __name__ == "__main__":
    raise SystemExit(main())
