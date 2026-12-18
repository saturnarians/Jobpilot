"""Company logos and sizes: what is asked, what is believed, and what is stored."""
from __future__ import annotations

import functools
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

import httpx

from jobpilot_collector.collect_all import load_registry
from jobpilot_collector.companies import employees, image_type, is_logo_url, logo_file, refresh_companies
from jobpilot_collector.models import normalize_job
from jobpilot_collector.store import JobStore

ROOT = Path(__file__).resolve().parents[2]
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 20
HIMALAYAS_LOGO = "https://cdn-images.himalayas.app/globex"
YEAR = datetime.now(timezone.utc).year


def count(amount: str, year: int | None, rank: str = "normal") -> dict:
    claim = {"rank": rank, "mainsnak": {"datavalue": {"value": {"amount": amount, "unit": "1"}}}}
    if year:
        claim["qualifiers"] = {"P585": [{"datavalue": {"value": {"time": f"+{year}-12-31T00:00:00Z"}}}]}
    return claim


def logo(name: str, **extra) -> dict:
    return {"rank": "normal", "mainsnak": {"datavalue": {"value": name}}, **extra}


class Facts(unittest.TestCase):
    def test_only_a_dated_recent_possible_head_count_is_believed(self) -> None:
        self.assertEqual(employees({"claims": {"P1128": [count("+900", 2024, "preferred"), count("+5300", 2026), count("+1", 2026)]}}, 2026), (5300, 2026))
        for claim in (count("+5300", None), count("+5300", 2022), count("+2.909", 2025), count("+5300", 2025, "deprecated"), count("+5300", 2031)):
            self.assertIsNone(employees({"claims": {"P1128": [claim]}}, 2026), claim)
        self.assertIsNone(employees({}, 2026))

    def test_a_former_logo_is_not_used(self) -> None:
        self.assertEqual(logo_file({"claims": {"P154": [logo("New_logo.svg"), logo("Old.svg", qualifiers={"P582": [{}]})]}}), "New logo.svg")

    def test_logos_come_from_known_hosts_and_are_pictures(self) -> None:
        self.assertTrue(is_logo_url(HIMALAYAS_LOGO))
        for url in (None, "http://cdn-images.himalayas.app/x", "https://evil.example/x", "https://cdn-images.himalayas.app:8443/x",
                    "https://a@cdn-images.himalayas.app/x", "https://127.0.0.1/x", "https://[bad/x"):
            self.assertFalse(is_logo_url(url), url)
        self.assertEqual(image_type(PNG), "image/png")
        self.assertIsNone(image_type(b"<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"))


class Refresh(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.store = JobStore(str(Path(self.directory.name) / "jobs.sqlite"), ROOT / "packages" / "persistence" / "migrations")
        registry = {source.policy.source_id: source for source in load_registry()}
        self.sources = [registry["greenhouse-stripe"], registry["himalayas"]]
        for source in self.sources:
            self.store.register_source(source.policy)
        self.save("greenhouse-stripe", "Stripe, Inc.")
        self.save("himalayas", "Globex", HIMALAYAS_LOGO)
        self.requests: list[httpx.Request] = []
        self.licence, self.image = "Public domain", httpx.Response(200, content=PNG)

    def tearDown(self) -> None:
        self.store.close()
        self.directory.cleanup()

    def save(self, source_id: str, company: str, logo_url: str | None = None) -> None:
        job = normalize_job({"id": "1", "title": "Engineer", "company": company, "company_logo": logo_url, "apply_url": "https://example.com/a",
                             "source_url": "https://example.com/a"}, allowed_hosts=("example.com",))
        self.store.save_jobs(source_id, [job])

    def answer(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if request.url.host == "www.wikidata.org":
            return httpx.Response(200, json={"entities": {request.url.params["ids"]: {"claims": {"P1128": [count("+8000", YEAR)], "P154": [logo("Stripe logo.svg")]}}}})
        if request.url.host == "commons.wikimedia.org":
            return httpx.Response(200, json={"query": {"pages": [{"title": "File:Stripe logo.svg", "imageinfo": [
                {"thumburl": "https://thumb.wikimedia.org/stripe.png", "extmetadata": {"LicenseShortName": {"value": self.licence}}}]}]}})
        return httpx.Response(self.image.status_code, content=self.image.content, request=request)

    def run_pass(self) -> dict[str, int]:
        self.requests.clear()
        client = functools.partial(httpx.Client, transport=httpx.MockTransport(self.answer))
        with mock.patch("jobpilot_collector.companies.httpx.Client", client), mock.patch("jobpilot_collector.companies.time.sleep"):
            return refresh_companies(self.store, self.sources, log=lambda _line: None)

    def rows(self) -> dict[str, tuple]:
        return {row["source_id"]: (row["company"], row["employees"], row["logo_type"], row["logo_due_at"] is None)
                for row in self.store.connection.execute("SELECT * FROM company_details")}

    def test_a_pass_stores_sizes_and_logos_and_the_next_one_asks_nothing(self) -> None:
        self.assertEqual(self.run_pass(), {"companies": 1, "logos": 2})
        self.assertEqual(self.rows(), {"greenhouse-stripe": ("", 8000, "image/png", True), "himalayas": ("Globex", None, "image/png", True)})
        self.save("himalayas", "Globex", HIMALAYAS_LOGO)
        self.assertEqual(self.run_pass(), {"companies": 0, "logos": 0})
        self.assertEqual(self.requests, [])
        self.save("himalayas", "Globex", HIMALAYAS_LOGO + "-new")
        self.assertEqual(self.run_pass()["logos"], 1, "a changed logo is downloaded again")

    def test_a_logo_that_needs_credit_is_left_out(self) -> None:
        self.licence = "CC BY-SA 4.0"
        self.run_pass()
        self.assertEqual(self.rows()["greenhouse-stripe"], ("", 8000, None, True))

    def test_a_bad_image_waits_and_a_rate_limit_stops_the_pass(self) -> None:
        self.image = httpx.Response(429)
        self.assertEqual(self.run_pass()["logos"], 0)
        self.assertEqual(len([r for r in self.requests if "wikimedia.org/stripe" in str(r.url) or "himalayas" in str(r.url)]), 1)
        self.image = httpx.Response(200, content=b"<svg/>")
        self.assertEqual(self.run_pass()["logos"], 0)
        self.run_pass()
        self.assertEqual(self.requests, [], "both are retried in a week, not on every pass")

    def test_a_failing_wikidata_does_not_stop_the_pass(self) -> None:
        with mock.patch("jobpilot_collector.companies._ask", side_effect=ValueError("maxlag")):
            self.assertEqual(self.run_pass(), {"companies": 0, "logos": 1})

    def test_details_of_a_company_without_open_jobs_are_removed(self) -> None:
        self.run_pass()
        self.store.connection.execute("UPDATE jobs SET active = 0")
        self.run_pass()
        self.assertEqual(self.rows(), {})


if __name__ == "__main__":
    unittest.main()
