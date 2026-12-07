"""Collector heartbeat and outside ping (docs/operations/monitoring.md)."""
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

import httpx

from jobpilot_collector.monitoring import ping_heartbeat, read_heartbeat_url
from jobpilot_collector.store import JobStore


class HeartbeatUrlTests(unittest.TestCase):
    def test_https_or_local_http_only(self):
        self.assertIsNone(read_heartbeat_url(""))
        self.assertEqual(read_heartbeat_url("https://hc-ping.com/abc"), "https://hc-ping.com/abc")
        self.assertEqual(read_heartbeat_url("http://uptime-kuma:3001/api/push/t"), "http://uptime-kuma:3001/api/push/t")
        self.assertEqual(read_heartbeat_url("http://10.0.0.5/ping"), "http://10.0.0.5/ping")
        with self.assertRaises(ValueError):
            read_heartbeat_url("http://example.com/ping")

    def test_ping_never_raises(self):
        ok = httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(200)))
        down = httpx.Client(transport=httpx.MockTransport(lambda request: (_ for _ in ()).throw(httpx.ConnectError("offline"))))
        self.assertTrue(ping_heartbeat("https://hc-ping.com/abc", ok))
        self.assertFalse(ping_heartbeat("https://hc-ping.com/abc", down))
        self.assertFalse(ping_heartbeat(None))


class HeartbeatRowTests(unittest.TestCase):
    def test_records_and_updates_one_row(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "db.sqlite")
            connection = sqlite3.connect(path)
            connection.execute("""CREATE TABLE service_heartbeats (service TEXT PRIMARY KEY, instance TEXT NOT NULL, started_at TEXT NOT NULL,
                last_seen_at TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{}')""")
            connection.commit(); connection.close()
            store = JobStore.__new__(JobStore)
            store.connection = sqlite3.connect(path)
            self.assertTrue(store.record_heartbeat("collector:1", "2026-12-07T00:00:00+00:00", {"lastPass": {"failed": 0}}))
            self.assertTrue(store.record_heartbeat("collector:1", "2026-12-07T00:00:00+00:00", {"lastPass": {"failed": 2}}))
            rows = store.connection.execute("SELECT service, details_json FROM service_heartbeats").fetchall()
            self.assertEqual(len(rows), 1)
            self.assertEqual(json.loads(rows[0][1])["lastPass"]["failed"], 2)
            store.connection.close()

    def test_missing_table_is_not_an_error(self):
        store = JobStore.__new__(JobStore)
        store.connection = sqlite3.connect(":memory:")
        self.assertFalse(store.record_heartbeat("collector:1", "2026-12-07T00:00:00+00:00", {}))


if __name__ == "__main__":
    unittest.main()
