"""The source registry and the collect-all pass."""
from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from jobpilot_collector.collect_all import DEFAULT_REGISTRY, collect_pass, is_due, load_registry
from jobpilot_collector.models import CollectionError
from jobpilot_collector.runner import Collector
from jobpilot_collector.store import JobStore

ROOT = Path(__file__).resolve().parents[2]


class Registry(unittest.TestCase):
    def test_the_committed_registry_loads_and_every_source_is_scoped_to_its_provider(self) -> None:
        sources = load_registry()
        self.assertGreaterEqual(len(sources), 200, "the registry promises at least 200 sources")
        hosts = {"greenhouse": {"boards-api.greenhouse.io"}, "lever": {"api.lever.co", "api.eu.lever.co"},
                 "ashby": {"api.ashbyhq.com"}, "smartrecruiters": {"api.smartrecruiters.com"}, "himalayas": {"himalayas.app"},
                 "jobicy": {"jobicy.com"}, "arbeitnow": {"www.arbeitnow.com"}}
        # Boards on the company's own subdomain are scoped to exactly that subdomain.
        subdomain = {"personio": "jobs.personio.de", "breezy": "breezy.hr", "bamboohr": "bamboohr.com", "recruitee": "recruitee.com"}
        for source in sources:
            policy = source.policy
            allowed = {f"{policy.board}.{subdomain[policy.provider]}"} if policy.provider in subdomain else hosts[policy.provider]
            self.assertTrue(set(policy.allowed_hosts) <= allowed and policy.allowed_hosts, policy.source_id)
            self.assertTrue(policy.feed_url.startswith("https://" + policy.allowed_hosts[0] + "/"), policy.source_id)
            self.assertTrue(policy.terms_url and policy.terms_reviewed_at and policy.attribution and policy.permission_basis)
            if policy.provider in {"greenhouse", "lever", "ashby", "smartrecruiters", "personio"}:
                self.assertTrue(policy.company, f"{policy.source_id} names its employer")
                self.assertIn(policy.company, policy.attribution)

    def test_no_source_from_providers_whose_terms_rule_out_jobpilot(self) -> None:
        # Remotive forbids showing its jobs behind a sign-up; We Work Remotely needs a partner token.
        document = json.loads(DEFAULT_REGISTRY.read_text(encoding="utf-8"))
        self.assertFalse({"remotive", "weworkremotely"} & ({source["provider"] for source in document["sources"]} | set(document["providers"])))

    def test_duplicate_ids_and_unknown_providers_fail_the_whole_load(self) -> None:
        document = json.loads(DEFAULT_REGISTRY.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "registry.json"
            first = next(s for s in document["sources"] if s["provider"] == "greenhouse")
            path.write_text(json.dumps({**document, "sources": [first, first]}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Duplicate source id"):
                load_registry(path)
            path.write_text(json.dumps({**document, "sources": [{"provider": "scraped-site", "board": "x"}]}), encoding="utf-8")
            with self.assertRaises(KeyError):
                load_registry(path)

    def test_lever_eu_sources_use_the_eu_host_only(self) -> None:
        document = json.loads(DEFAULT_REGISTRY.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "registry.json"
            path.write_text(json.dumps({**document, "sources": [{"provider": "lever", "board": "acme", "company": "Acme", "region": "eu"}]}), encoding="utf-8")
            [source] = load_registry(path)
        self.assertEqual(source.policy.feed_url, "https://api.eu.lever.co/v0/postings/acme?mode=json")
        self.assertEqual(source.policy.allowed_hosts, ("api.eu.lever.co",))


class CollectPass(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.store = JobStore(str(Path(self.directory.name) / "jobs.sqlite"), ROOT / "packages" / "persistence" / "migrations")
        self.sources = [source for source in load_registry() if source.policy.provider in {"jobicy", "himalayas"}]

    def tearDown(self) -> None:
        self.store.close()
        self.directory.cleanup()

    def test_one_failing_source_does_not_stop_the_others_and_cooldowns_skip_without_requests(self) -> None:
        calls: list[str] = []

        def fake_run(_collector, policy):
            calls.append(policy.source_id)
            self.store.register_source(policy)
            if policy.source_id == "himalayas":
                raise CollectionError("SOURCE_FETCH_FAILED", "down")
            later = (datetime.now(timezone.utc) + timedelta(hours=6)).isoformat(timespec="seconds")
            self.store.update_source_state(policy.source_id, status="SUCCESS", next_allowed_at=later)
            return {"sourceId": policy.source_id, "status": "SUCCESS", "inserted": 3, "updated": 0}

        with mock.patch.object(Collector, "run_json_feed", fake_run), mock.patch("jobpilot_collector.collect_all.time.sleep"):
            first = collect_pass(self.store, self.sources, log=lambda _line: None)
            second = collect_pass(self.store, self.sources, log=lambda _line: None)
        self.assertEqual(first, {"fetched": 1, "skipped": 0, "failed": 1, "inserted": 3, "updated": 0})
        self.assertEqual(second["skipped"], 1, "jobicy is in its cooldown")
        self.assertEqual(calls.count("jobicy"), 1)

    def test_a_blocked_source_is_never_due(self) -> None:
        policy = self.sources[0].policy
        self.store.register_source(policy)
        self.store.connection.execute("UPDATE job_sources SET enabled = 0, last_status = 'BLOCKED' WHERE id = ?", (policy.source_id,))
        self.store.connection.commit()
        self.assertFalse(is_due(self.store, policy, datetime.now(timezone.utc)))


if __name__ == "__main__":
    unittest.main()


class SharedDatabase(unittest.TestCase):
    """The collector writes into the database the API created and migrated."""

    def test_opening_an_api_migrated_database_never_reruns_one_off_migrations(self) -> None:
        import subprocess
        with tempfile.TemporaryDirectory() as directory:
            db = str(Path(directory) / "jobpilot.sqlite")
            # Let the real API store create and migrate the database (all versions, including ALTER TABLE ones).
            subprocess.run(["node", "--experimental-strip-types", "-e",
                            f"const {{ SqliteStore }} = await import('{ROOT}/packages/persistence/src/sqlite-store.ts'); new SqliteStore({json.dumps(db)}).close();"],
                           check=True, cwd=ROOT, capture_output=True)
            # Before the fix this raised "duplicate column name: role" (migration 018) on every collector pass.
            for _ in range(2):
                store = JobStore(db, ROOT / "packages" / "persistence" / "migrations")
                store.close()

    def test_jobs_are_saved_with_dedupe_keys_and_ranks(self) -> None:
        from jobpilot_collector.models import normalize_job
        with tempfile.TemporaryDirectory() as directory:
            store = JobStore(str(Path(directory) / "jobs.sqlite"), ROOT / "packages" / "persistence" / "migrations")
            policy = load_registry()[0].policy
            store.register_source(policy)
            job = normalize_job({"id": "1", "title": "Senior Engineer (Go)", "company": "Acme, Inc.", "apply_url": "https://example.com/a",
                                 "source_url": "https://example.com/a"}, allowed_hosts=("example.com",))
            store.save_jobs(policy.source_id, [job], dedupe_rank=0)
            row = store.connection.execute("SELECT dedupe_key, dedupe_rank FROM jobs").fetchone()
            self.assertEqual((row["dedupe_key"], row["dedupe_rank"]), ("acme|senior engineer go", 0))
            store.close()
