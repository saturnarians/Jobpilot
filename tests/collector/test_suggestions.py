"""Boards suggested by pasted links: the collector's check, and adding them as sources (suggestions.py)."""
from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx

from jobpilot_collector.collect_all import DEFAULT_REGISTRY, load_providers, load_registry
from jobpilot_collector.store import JobStore
from jobpilot_collector.suggestions import MAX_ATTEMPTS, added_sources, check_suggestions, display_name

ROOT = Path(__file__).resolve().parents[2]
NOW = datetime(2026, 12, 14, 10, 0, tzinfo=timezone.utc)


def lever_jobs(count: int) -> bytes:
    return json.dumps([{
        "id": f"job-{index}", "text": f"Engineer {index}", "categories": {"location": "Remote"}, "workplaceType": "remote",
        "descriptionPlain": "Build things.", "hostedUrl": f"https://jobs.lever.co/acme/job-{index}",
        "applyUrl": f"https://jobs.lever.co/acme/job-{index}/apply", "createdAt": 1765700000000,
    } for index in range(count)]).encode()


class Fake:
    """Answers feed requests by URL and records them, so a test can prove no request was made."""

    def __init__(self, answers: dict[str, tuple[int, bytes]]):
        self.answers = answers
        self.requested: list[str] = []
        self.on_request = None

    def __call__(self, url: str) -> httpx.Response:
        self.requested.append(url)
        if self.on_request:
            self.on_request(url)
        for prefix, (status, body) in self.answers.items():
            if url.startswith(prefix):
                return httpx.Response(status, content=body)
        raise httpx.ConnectError("no route")


class Suggestions(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.store = JobStore(str(Path(self.tmp.name) / "db.sqlite"), ROOT / "packages" / "persistence" / "migrations")
        self.providers = load_providers()
        self.registry_ids = {source.policy.source_id for source in load_registry()}

    def tearDown(self) -> None:
        self.store.close()
        self.tmp.cleanup()

    def suggest(self, key: str, provider: str | None, board: str | None, *, status: str = "PENDING_CHECK", region: str | None = None,
                times: int = 1, attempts: int = 0) -> None:
        with self.store.connection:
            self.store.connection.execute(
                """INSERT INTO job_source_suggestions (key,provider,board,region,host,status,times_suggested,attempts,
                first_suggested_at,last_suggested_at,next_check_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                (key, provider, board, region, "example", status, times, attempts, NOW.isoformat(), NOW.isoformat(),
                 (NOW - timedelta(minutes=1)).isoformat() if provider else None))

    def row(self, key: str):
        return self.store.connection.execute("SELECT * FROM job_source_suggestions WHERE key=?", (key,)).fetchone()

    def check(self, fake: Fake, **kwargs):
        return check_suggestions(self.store, self.providers, self.registry_ids, get=fake, now=NOW, log=lambda _: None, **kwargs)

    def test_a_board_with_jobs_is_added_and_then_collected_with_its_providers_terms(self) -> None:
        self.suggest("lever::acme-labs", "lever", "acme-labs")
        fake = Fake({"https://api.lever.co/v0/postings/acme-labs": (200, lever_jobs(2))})
        self.assertEqual(self.check(fake), {"ADDED": 1})
        row = self.row("lever::acme-labs")
        self.assertEqual((row["status"], row["jobs_found"], row["source_id"]), ("ADDED", 2, "lever-acme-labs"))

        [source] = added_sources(self.store, self.providers, self.registry_ids, log=lambda _: None)
        policy = source.policy
        self.assertEqual(policy.source_id, "lever-acme-labs")
        self.assertEqual(policy.allowed_hosts, ("api.lever.co",))
        self.assertEqual(policy.company, "Acme Labs")
        self.assertIn("Acme Labs", policy.attribution)
        rules = json.loads(DEFAULT_REGISTRY.read_text())["providers"]["lever"]
        self.assertEqual((policy.terms_url, policy.permission_basis), (rules["terms_url"], rules["permission_basis"]))

    def test_providers_without_documented_terms_wait_for_an_operator_and_are_never_fetched_first(self) -> None:
        self.suggest("breezy::acme", "breezy", "acme")
        fake = Fake({})
        self.assertEqual(self.check(fake), {"NEEDS_REVIEW": 1})
        self.assertEqual(fake.requested, [])
        self.assertIn("operator", self.row("breezy::acme")["note"])
        # Once approved (pnpm admin sources approve), the next pass checks it.
        with self.store.connection:
            self.store.connection.execute("UPDATE job_source_suggestions SET status='APPROVED', next_check_at=? WHERE key='breezy::acme'",
                                          ((NOW - timedelta(minutes=1)).isoformat(),))
        fake = Fake({"https://acme.breezy.hr/json": (200, b"[]")})
        self.assertEqual(self.check(fake), {"EMPTY": 1})
        self.assertEqual(fake.requested, ["https://acme.breezy.hr/json"])

    def test_missing_empty_and_failing_boards(self) -> None:
        self.suggest("ashby::gone", "ashby", "gone")
        self.suggest("ashby::quiet", "ashby", "quiet")
        self.suggest("ashby::flaky", "ashby", "flaky")
        self.suggest("ashby::broken", "ashby", "broken", attempts=MAX_ATTEMPTS - 1)
        fake = Fake({"https://api.ashbyhq.com/posting-api/job-board/gone": (404, b""),
                     "https://api.ashbyhq.com/posting-api/job-board/quiet": (200, b'{"jobs": []}'),
                     "https://api.ashbyhq.com/posting-api/job-board/flaky": (503, b""),
                     "https://api.ashbyhq.com/posting-api/job-board/broken": (200, b"not json")})
        self.assertEqual(self.check(fake), {"NOT_FOUND": 1, "EMPTY": 1, "FAILED": 2})
        self.assertIsNone(self.row("ashby::gone")["next_check_at"])
        self.assertEqual(self.row("ashby::quiet")["next_check_at"], (NOW + timedelta(days=7)).isoformat(timespec="seconds"))
        flaky = self.row("ashby::flaky")
        self.assertEqual((flaky["attempts"], flaky["next_check_at"]), (1, (NOW + timedelta(hours=1)).isoformat(timespec="seconds")))
        self.assertIsNone(self.row("ashby::broken")["next_check_at"], "gives up after the last attempt")
        self.assertEqual(added_sources(self.store, self.providers, self.registry_ids), [])

    def test_registry_boards_win_sites_are_never_fetched_and_each_pass_checks_a_few(self) -> None:
        listed = next(source for source in load_registry() if source.policy.provider == "greenhouse")
        self.suggest(f"greenhouse::{listed.board}", "greenhouse", listed.board.upper(), times=100)
        self.suggest("host:careers.example.com", None, None, status="NEEDS_REVIEW", times=50)
        for index in range(12):
            self.suggest(f"lever::co{index}", "lever", f"co{index}", times=index + 1)
        fake = Fake({"https://api.lever.co/": (200, lever_jobs(1))})
        self.assertEqual(self.check(fake, limit=5), {"ALREADY_LISTED": 1, "ADDED": 4})
        self.assertEqual(self.row(f"greenhouse::{listed.board}")["status"], "ALREADY_LISTED", "matched without case")
        self.assertEqual(fake.requested, [f"https://api.lever.co/v0/postings/co{index}?mode=json" for index in (11, 10, 9, 8)],
                         "most-pasted first; the listed board and the bare site cost no request")
        self.assertEqual(self.row("host:careers.example.com")["status"], "NEEDS_REVIEW")

    def test_an_operator_rejection_during_the_check_wins(self) -> None:
        self.suggest("lever::acme", "lever", "acme")
        fake = Fake({"https://api.lever.co/v0/postings/acme": (200, lever_jobs(1))})
        fake.on_request = lambda _url: self.store.connection.execute(
            "UPDATE job_source_suggestions SET status='REJECTED' WHERE key='lever::acme'") and self.store.connection.commit()
        self.check(fake)
        self.assertEqual(self.row("lever::acme")["status"], "REJECTED")

    def test_a_full_pass_collects_added_boards_and_only_runs_exactly_what_was_named(self) -> None:
        from unittest import mock
        from jobpilot_collector import collect_all
        self.suggest("lever::acme", "lever", "acme")
        with self.store.connection:
            self.store.connection.execute("UPDATE job_source_suggestions SET status='ADDED', source_id='lever-acme' WHERE key='lever::acme'")
        db_path = self.store.db_path
        seen: list[list[str]] = []

        def fake_pass(_store, sources, **_kwargs):
            seen.append([source.policy.source_id for source in sources])
            return {"fetched": 0, "skipped": 0, "failed": 0, "inserted": 0, "updated": 0}

        with mock.patch.dict("os.environ", {"JOBPILOT_DB_PATH": db_path}), \
                mock.patch.object(collect_all, "collect_pass", fake_pass), \
                mock.patch("jobpilot_collector.suggestions.check_suggestions", return_value={}) as check:
            self.assertEqual(collect_all.main([]), 0)
            self.assertIn("lever-acme", seen[-1])
            self.assertEqual(check.call_count, 1)
            self.assertEqual(collect_all.main(["--only", "himalayas"]), 0)
            self.assertEqual(seen[-1], ["himalayas"])
            self.assertEqual(check.call_count, 1, "--only checks no suggestions")

    def test_display_names(self) -> None:
        self.assertEqual(display_name("acme-labs"), "Acme Labs")
        self.assertEqual(display_name("BoschGroup"), "BoschGroup")
        self.assertEqual(display_name("open_ai.io"), "Open Ai Io")


if __name__ == "__main__":
    unittest.main()
