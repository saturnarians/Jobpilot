"""When broken job sources should alert a maintainer."""
from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from jobpilot_collector.source_health import MARKER, decide, main, render_issue


def result(source: str, status: str, **extra) -> dict:
    return {"source": source, "provider": source.split("-")[0], "company": source.split("-", 1)[-1].title(), "status": status, **extra}


class Decide(unittest.TestCase):
    def test_first_run_records_a_baseline_and_never_alerts(self) -> None:
        decision = decide([result("greenhouse-acme", "NOT_FOUND", http=404)], None)
        self.assertEqual(decision["action"], "close")
        self.assertEqual([item["source"] for item in decision["watching"]], ["greenhouse-acme"])
        self.assertFalse(decision["had_previous"])

    def test_one_bad_week_is_watched_not_alerted(self) -> None:
        decision = decide([result("lever-acme", "HTTP_ERROR", http=502)], [result("lever-acme", "OK")])
        self.assertEqual((decision["action"], decision["confirmed"]), ("close", []))
        self.assertEqual(len(decision["watching"]), 1)

    def test_two_bad_weeks_in_a_row_are_confirmed(self) -> None:
        previous = [result("greenhouse-acme", "NOT_FOUND", http=404), result("ashby-globex", "ERROR", error="ConnectError")]
        current = [result("greenhouse-acme", "NOT_FOUND", http=404), result("ashby-globex", "OK"), result("lever-new", "NOT_FOUND", http=404)]
        decision = decide(current, previous)
        self.assertEqual(decision["action"], "open_or_update")
        self.assertEqual([item["source"] for item in decision["confirmed"]], ["greenhouse-acme"])
        self.assertEqual([item["source"] for item in decision["watching"]], ["lever-new"])

    def test_a_failure_that_changes_kind_still_counts_as_consecutive(self) -> None:
        decision = decide([result("greenhouse-acme", "NOT_FOUND", http=404)], [result("greenhouse-acme", "HTTP_ERROR", http=503)])
        self.assertEqual(len(decision["confirmed"]), 1)

    def test_empty_boards_are_normal_not_failures(self) -> None:
        decision = decide([result("ashby-quiet", "EMPTY")], [result("ashby-quiet", "EMPTY")])
        self.assertEqual((decision["action"], decision["confirmed"], decision["watching"], decision["empty"]), ("close", [], [], 1))

    def test_recovery_closes(self) -> None:
        decision = decide([result("greenhouse-acme", "OK")], [result("greenhouse-acme", "NOT_FOUND", http=404)])
        self.assertEqual(decision["action"], "close")


class IssueBody(unittest.TestCase):
    def test_lists_each_confirmed_source_with_what_to_do(self) -> None:
        decision = decide([result("greenhouse-acme", "NOT_FOUND", http=404), result("lever-new", "ERROR", error="ConnectError"), result("ashby-ok", "OK")],
                          [result("greenhouse-acme", "NOT_FOUND", http=404)])
        body = render_issue(decision, run_url="https://github.com/x/y/actions/runs/1", now=datetime(2026, 12, 7, tzinfo=timezone.utc))
        self.assertTrue(body.startswith(MARKER))
        self.assertIn("on 2026-12-07 found **1 job source(s) failing two checks in a row**", body)
        self.assertIn("| `greenhouse-acme` | Acme | NOT_FOUND | 404 | The board was removed or renamed.", body)
        self.assertIn("first time (alerted next week if they still fail): `lever-new`", body)
        self.assertIn("https://github.com/x/y/actions/runs/1", body)

    def test_cli_handles_a_missing_previous_report(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            (folder / "current.json").write_text(json.dumps([result("greenhouse-acme", "OK")]), encoding="utf-8")
            code = main(["--current", str(folder / "current.json"), "--previous", str(folder / "absent.json"),
                         "--decision", str(folder / "decision.json"), "--issue-body", str(folder / "issue.md")])
            self.assertEqual(code, 0)
            self.assertEqual(json.loads((folder / "decision.json").read_text())["action"], "close")


if __name__ == "__main__":
    unittest.main()
