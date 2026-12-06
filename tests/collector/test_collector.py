from __future__ import annotations

import gzip
import json
import sqlite3
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from jobpilot_collector.models import CollectionError, SourcePolicy, normalize_job
from jobpilot_collector.runner import Collector
from jobpilot_collector.store import JobStore

ROOT = Path(__file__).resolve().parents[2]


class FeedHandler(BaseHTTPRequestHandler):
    mode = "success"
    requests = 0
    transient_remaining = 0

    def do_GET(self):
        type(self).requests += 1
        if self.mode == "blocked":
            self.send_response(403); self.end_headers(); return
        if self.mode == "limited":
            self.send_response(429); self.send_header("Retry-After", "60"); self.end_headers(); return
        if self.mode == "transient" and type(self).transient_remaining > 0:
            type(self).transient_remaining -= 1
            self.send_response(503); self.end_headers(); return
        if self.headers.get("If-None-Match") == '"fixture-v1"':
            self.send_response(304); self.end_headers(); return
        payload = {"jobs": [
            {"id": "job-1", "title": "Backend Engineer", "company": "Example Co", "location": "Remote",
             "work_mode": "REMOTE", "description": "Build APIs", "apply_url": f"http://127.0.0.1:{self.server.server_port}/apply/1",
             "source_url": f"http://127.0.0.1:{self.server.server_port}/jobs/1", "posted_at": "2026-10-01T10:00:00Z"},
            {"id": "bad", "title": "", "company": "No Title", "apply_url": "javascript:alert(1)",
             "source_url": "https://example.test/jobs/bad"},
        ]}
        body = json.dumps(payload).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.send_header("ETag", '"fixture-v1"')
        if self.mode == "gzip":  # what Greenhouse, Lever and Ashby actually send
            body = gzip.compress(body)
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)

    def log_message(self, *_args):
        pass


class CollectorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), FeedHandler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.url = f"http://127.0.0.1:{cls.server.server_port}/feed.json"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown(); cls.server.server_close(); cls.thread.join(timeout=2)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="jobpilot-collector-")
        self.db = str(Path(self.temp.name) / "jobpilot.sqlite")
        self.store = JobStore(self.db, ROOT / "packages" / "persistence" / "migrations")
        FeedHandler.mode = "success"
        FeedHandler.requests = 0
        FeedHandler.transient_remaining = 0
        self.policy = SourcePolicy(
            source_id="fixture-feed", name="Fixture Feed", feed_url=self.url,
            permission_basis="Local fixture server owned by the test", attribution="Test fixture attribution",
            allowed_hosts=("127.0.0.1",), terms_url=self.url, terms_reviewed_at="2026-10-13T00:00:00Z",
            enabled=True, min_interval_seconds=0,
        )

    def tearDown(self):
        self.store.close(); self.temp.cleanup()

    def test_policy_requires_https_except_explicit_loopback_test(self):
        with self.assertRaises(CollectionError) as error:
            self.policy.validate()
        self.assertEqual(error.exception.code, "SOURCE_URL_SCHEME")
        self.policy.validate(allow_loopback_http=True)

    def test_policy_requires_permission_and_host_allowlist(self):
        bad = SourcePolicy("bad", "Bad", self.url, "", "credit", ("127.0.0.1",), enabled=True, terms_url=self.url, terms_reviewed_at="2026-10-13T00:00:00Z")
        with self.assertRaises(CollectionError) as error:
            bad.validate(allow_loopback_http=True)
        self.assertEqual(error.exception.code, "SOURCE_POLICY_INCOMPLETE")
        bad_host = SourcePolicy("bad", "Bad", self.url, "documented permission", "credit", ("example.test",), terms_url=self.url, terms_reviewed_at="2026-10-13T00:00:00Z", enabled=True)
        with self.assertRaises(CollectionError) as error:
            bad_host.validate(allow_loopback_http=True)
        self.assertEqual(error.exception.code, "SOURCE_HOST_NOT_ALLOWED")

    def test_enabled_source_requires_terms_review_timestamp(self):
        incomplete = SourcePolicy("review", "Review", self.url, "documented permission", "credit", ("127.0.0.1",), enabled=True)
        with self.assertRaises(CollectionError) as error:
            incomplete.validate(allow_loopback_http=True)
        self.assertEqual(error.exception.code, "SOURCE_TERMS_REVIEW_REQUIRED")

    def test_feed_records_are_normalized_and_deduplicated(self):
        collector = Collector(self.store, allow_loopback_http=True)
        first = collector.run_json_feed(self.policy)
        self.assertEqual((first["status"], first["seen"], first["inserted"], first["rejected"]), ("SUCCESS", 2, 1, 1))
        second = collector.run_json_feed(self.policy)
        self.assertEqual(second["status"], "NOT_MODIFIED")
        count = self.store.connection.execute("SELECT COUNT(*) FROM jobs").fetchone()[0]
        self.assertEqual(count, 1)
        row = self.store.connection.execute("SELECT title,company,work_mode FROM jobs").fetchone()
        self.assertEqual(tuple(row), ("Backend Engineer", "Example Co", "REMOTE"))
        source = self.store.connection.execute("SELECT terms_url,terms_reviewed_at,retention_days FROM job_sources WHERE id='fixture-feed'").fetchone()
        self.assertEqual(source["terms_url"], self.url)
        self.assertEqual(source["terms_reviewed_at"], "2026-10-13T00:00:00Z")
        self.assertEqual(source["retention_days"], 30)

    def test_gzipped_feeds_are_decoded_once(self):
        # Regression: the streamed body is already decompressed; re-wrapping it with the original Content-Encoding
        # header made httpx decompress it again, so every real (gzipped) source failed with SOURCE_FETCH_FAILED.
        FeedHandler.mode = "gzip"
        result = Collector(self.store, allow_loopback_http=True).run_json_feed(self.policy)
        self.assertEqual(result["status"], "SUCCESS")
        self.assertEqual(result["inserted"], 1)

    def test_stale_jobs_are_deactivated_by_source_retention_window(self):
        self.store.connection.execute(
            "INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,1,?,?)",
            ("old-source", "Old", self.url, "fixture permission", "fixture attribution", '["127.0.0.1"]', "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"),
        )
        self.store.connection.execute(
            "INSERT INTO jobs (id,source_id,external_id,title,company,apply_url,source_url,first_seen_at,last_seen_at,content_hash,active) VALUES (?,?,?,?,?,?,?,?,?,?,1)",
            ("old-job", "old-source", "old-external", "Old job", "Example", "https://jobs.example/apply", "https://jobs.example/job", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", "hash"),
        )
        self.store.connection.commit()
        self.assertEqual(self.store.expire_stale_jobs("old-source", 30), 1)
        active = self.store.connection.execute("SELECT active FROM jobs WHERE id='old-job'").fetchone()[0]
        self.assertEqual(active, 0)

    def test_transient_server_error_uses_one_bounded_retry(self):
        FeedHandler.mode = "transient"
        FeedHandler.transient_remaining = 1
        result = Collector(self.store, allow_loopback_http=True).run_json_feed(self.policy)
        self.assertEqual(result["status"], "SUCCESS")
        self.assertEqual(FeedHandler.requests, 2)

    def test_403_disables_source_and_does_not_retry_on_next_run(self):
        FeedHandler.mode = "blocked"
        collector = Collector(self.store, allow_loopback_http=True)
        first = collector.run_json_feed(self.policy)
        self.assertEqual(first["status"], "BLOCKED")
        calls = FeedHandler.requests
        FeedHandler.mode = "success"
        second = collector.run_json_feed(self.policy)
        self.assertEqual(second["status"], "DISABLED")
        self.assertEqual(FeedHandler.requests, calls)

    def test_429_records_retry_after_and_prevents_early_fetch(self):
        FeedHandler.mode = "limited"
        collector = Collector(self.store, allow_loopback_http=True)
        first = collector.run_json_feed(self.policy)
        self.assertEqual(first["status"], "RATE_LIMITED")
        self.assertIn("nextAllowedAt", first)
        calls = FeedHandler.requests
        second = collector.run_json_feed(self.policy)
        self.assertEqual(second["status"], "QUOTA_EXCEEDED")
        self.assertEqual(FeedHandler.requests, calls)

    def test_disabled_source_never_makes_a_request(self):
        policy = SourcePolicy(**{**self.policy.__dict__, "enabled": False})
        result = Collector(self.store, allow_loopback_http=True).run_json_feed(policy)
        self.assertEqual(result["status"], "DISABLED")
        self.assertEqual(FeedHandler.requests, 0)

    def test_feed_urls_and_dates_are_validated(self):
        with self.assertRaises(CollectionError) as error:
            normalize_job({"id": "x", "title": "Title", "company": "Co", "apply_url": "javascript:alert(1)", "source_url": "https://jobs.example/x"}, allowed_hosts=("127.0.0.1",))
        self.assertEqual(error.exception.code, "JOB_URL_INVALID")
        with self.assertRaises(CollectionError) as error:
            normalize_job({"id": "x", "title": "Title", "company": "Co", "apply_url": "https://jobs.example/x", "source_url": "https://jobs.example/x", "posted_at": "not-a-date"}, allowed_hosts=("127.0.0.1",))
        self.assertEqual(error.exception.code, "JOB_DATE_INVALID")


if __name__ == "__main__":
    unittest.main()
