"""Provider parsers against fixtures shaped like each official API's documented response."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx

from jobpilot_collector.models import CollectionError, SourcePolicy, normalize_job
from jobpilot_collector.providers import feed_url, has_more_pages, to_canonical
from jobpilot_collector.runner import Collector
from jobpilot_collector.store import JobStore

ROOT = Path(__file__).resolve().parents[2]


def canonical_ok(record: dict, hosts: tuple[str, ...] = ("example.com",)) -> None:
    """Every converted record must pass the collector's own validation unchanged."""
    normalize_job(record, allowed_hosts=hosts)


class ProviderParsers(unittest.TestCase):
    def test_greenhouse_unescapes_content_and_uses_the_board_url(self) -> None:
        payload = {"jobs": [{
            "id": 4012345, "title": "Senior Backend Engineer", "location": {"name": "Remote - EMEA"},
            "absolute_url": "https://job-boards.greenhouse.io/acme/jobs/4012345",
            "updated_at": "2026-11-30T10:00:00-05:00", "first_published": "2026-11-20T09:00:00-05:00",
            "content": "&lt;p&gt;Build &amp;amp; ship&lt;/p&gt;&lt;ul&gt;&lt;li&gt;Go&lt;/li&gt;&lt;li&gt;Postgres&lt;/li&gt;&lt;/ul&gt;&lt;script&gt;x()&lt;/script&gt;",
        }], "meta": {"total": 1}}
        [job] = to_canonical("greenhouse", payload, company="Acme")
        self.assertEqual(job["id"], "4012345")
        self.assertEqual(job["company"], "Acme")
        self.assertEqual(job["work_mode"], "REMOTE")
        self.assertEqual(job["description"], "Build & ship\nGo\nPostgres")
        self.assertEqual(job["posted_at"], "2026-11-20T09:00:00-05:00")
        canonical_ok(job)

    def test_lever_reads_workplace_type_lists_and_millisecond_dates(self) -> None:
        payload = [{
            "id": "5ba07d3f-aaaa", "text": "Frontend Engineer", "hostedUrl": "https://jobs.lever.co/acme/5ba07d3f-aaaa",
            "applyUrl": "https://jobs.lever.co/acme/5ba07d3f-aaaa/apply", "createdAt": 1764500000000,
            "categories": {"location": "Lagos, Nigeria", "team": "Web"}, "workplaceType": "hybrid",
            "descriptionPlain": "Join us.", "lists": [{"text": "You have", "content": "<li>React</li><li>TypeScript</li>"}],
            "additionalPlain": "Equal opportunity employer.",
        }, "not-a-job"]
        [job] = to_canonical("lever", payload, company="Acme")
        self.assertEqual(job["work_mode"], "HYBRID")
        self.assertEqual(job["apply_url"], "https://jobs.lever.co/acme/5ba07d3f-aaaa/apply")
        self.assertIn("You have\nReact\nTypeScript", job["description"])
        self.assertTrue(job["posted_at"].startswith("2025-11-30T"))
        canonical_ok(job)

    def test_ashby_skips_unlisted_jobs_and_maps_remote(self) -> None:
        payload = {"apiVersion": "1", "jobs": [
            {"id": "a1", "title": "Platform Engineer", "location": "Remote", "isRemote": True, "isListed": True,
             "jobUrl": "https://jobs.ashbyhq.com/acme/a1", "applyUrl": "https://jobs.ashbyhq.com/acme/a1/application",
             "publishedAt": "2026-11-28T12:00:00.000+00:00", "descriptionPlain": "Kubernetes and Go."},
            {"id": "a2", "title": "Hidden", "isListed": False, "jobUrl": "https://jobs.ashbyhq.com/acme/a2"},
        ]}
        [job] = to_canonical("ashby", payload, company="Acme")
        self.assertEqual((job["title"], job["work_mode"]), ("Platform Engineer", "REMOTE"))
        canonical_ok(job)

    def test_himalayas_keeps_its_application_link_and_unix_dates(self) -> None:
        payload = {"offset": 0, "limit": 20, "totalCount": 45, "jobs": [{
            "title": "Data Engineer", "companyName": "Globex", "excerpt": "Short",
            "description": "<p>Pipelines in <b>Python</b></p>", "pubDate": 1764460800,
            "locationRestrictions": ["Nigeria", "Kenya"],
            "applicationLink": "https://himalayas.app/companies/globex/jobs/data-engineer",
            "guid": "https://himalayas.app/companies/globex/jobs/data-engineer",
        }]}
        [job] = to_canonical("himalayas", payload)
        self.assertEqual(job["apply_url"], "https://himalayas.app/companies/globex/jobs/data-engineer")
        self.assertEqual(job["location"], "Nigeria, Kenya")
        self.assertEqual(job["description"], "Pipelines in Python")
        self.assertEqual(job["posted_at"], "2025-11-30T00:00:00+00:00")
        canonical_ok(job)
        self.assertTrue(has_more_pages("himalayas", payload, 0, 1))
        self.assertTrue(has_more_pages("himalayas", payload, 1, 1))
        self.assertFalse(has_more_pages("himalayas", payload, 2, 1), "45 jobs is three pages of 20")

    def test_jobicy_unescapes_titles_and_parses_space_separated_dates(self) -> None:
        payload = {"jobs": [{"id": 155928, "url": "https://jobicy.com/jobs/155928-sdet", "jobTitle": "QA &amp; SDET",
                             "companyName": "Initech", "jobGeo": "EMEA", "jobDescription": "<p>Tests</p>", "pubDate": "2026-11-29 14:05:00"}]}
        [job] = to_canonical("jobicy", payload)
        self.assertEqual(job["title"], "QA & SDET")
        self.assertEqual(job["posted_at"], "2026-11-29T14:05:00+00:00")
        canonical_ok(job)

    def test_arbeitnow_pages_until_no_next_link(self) -> None:
        payload = {"data": [{"slug": "backend-dev-berlin-1", "company_name": "Hooli", "title": "Backend Developer",
                             "description": "<p>PHP</p>", "remote": False, "url": "https://www.arbeitnow.com/jobs/companies/hooli/backend-dev-berlin-1",
                             "location": "Berlin", "created_at": 1764400000}], "links": {"next": "https://www.arbeitnow.com/api/job-board-api?page=2"}}
        [job] = to_canonical("arbeitnow", payload)
        self.assertEqual(job["work_mode"], "ONSITE")
        canonical_ok(job)
        self.assertTrue(has_more_pages("arbeitnow", payload, 0, 1))
        self.assertFalse(has_more_pages("arbeitnow", {"data": [], "links": {"next": None}}, 1, 0))

    def test_found_in_live_data_long_locations_and_plain_http_links(self) -> None:
        # Both cases came from the live check: a 40-city location list, and an employer careers link on http.
        cities = ", ".join(f"City {index}" for index in range(60))
        payload = {"jobs": [{"id": 77, "title": "Engineer", "location": {"name": cities},
                             "absolute_url": "http://careers.example.com/jobs?gh_jid=77", "content": ""}]}
        [job] = to_canonical("greenhouse", payload, company="Example", board="example")
        self.assertLessEqual(len(job["location"]), 300)
        self.assertTrue(job["location"].endswith("…"))
        self.assertEqual(job["apply_url"], "https://job-boards.greenhouse.io/example/jobs/77")

    def test_greenhouse_address_is_judged_by_its_host(self) -> None:
        own = "https://job-boards.greenhouse.io/example/jobs/77"
        for url, expected in (("https://careers.example.com/?from=greenhouse.io/", own), ("https://greenhouse.io.example.com/jobs/77", own),
                              ("https://boards.greenhouse.io/example/jobs/77", "https://boards.greenhouse.io/example/jobs/77")):
            [job] = to_canonical("greenhouse", {"jobs": [{"id": 77, "title": "Engineer", "absolute_url": url}]}, company="Example", board="example")
            self.assertEqual(job["apply_url"], expected)
        canonical_ok(job)

    def test_wrong_shapes_are_rejected_not_guessed(self) -> None:
        for provider, payload in (("greenhouse", []), ("lever", {"jobs": []}), ("ashby", {"data": []}), ("himalayas", "x")):
            with self.assertRaises(ValueError, msg=provider):
                to_canonical(provider, payload, company="Acme")

    def test_board_slugs_cannot_inject_paths_or_hosts(self) -> None:
        self.assertEqual(feed_url("greenhouse", "stripe"), "https://boards-api.greenhouse.io/v1/boards/stripe/jobs?content=true")
        for bad in ("../admin", "a/b", "evil.com?x=", "", None):
            with self.assertRaises(ValueError, msg=repr(bad)):
                feed_url("lever", bad)


class RunnerPagination(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.store = JobStore(str(Path(self.directory.name) / "jobs.sqlite"), ROOT / "packages" / "persistence" / "migrations")

    def tearDown(self) -> None:
        self.store.close()
        self.directory.cleanup()

    def policy(self, **overrides) -> SourcePolicy:
        values = dict(source_id="himalayas", name="Himalayas", feed_url=feed_url("himalayas", None), provider="himalayas",
                      permission_basis="Public API", attribution="Jobs via Himalayas", allowed_hosts=("himalayas.app",),
                      terms_url="https://himalayas.app/api", terms_reviewed_at="2026-12-06T00:00:00Z", enabled=True,
                      max_requests_per_run=3, min_interval_seconds=3600)
        values.update(overrides)
        return SourcePolicy(**values)

    @staticmethod
    def page(offset: int, total: int = 50) -> httpx.Response:
        jobs = [{"title": f"Job {offset + index}", "companyName": "Globex", "applicationLink": f"https://himalayas.app/j/{offset + index}",
                 "guid": f"https://himalayas.app/j/{offset + index}", "pubDate": 1764460800} for index in range(min(20, total - offset))]
        return httpx.Response(200, json={"totalCount": total, "jobs": jobs}, request=httpx.Request("GET", "https://himalayas.app/jobs/api"))

    def test_fetches_pages_within_the_request_budget(self) -> None:
        requested: list[str] = []

        def fake_get(_policy, _headers, url):
            requested.append(url)
            return self.page(int(url.split("offset=")[1]))

        with mock.patch.object(Collector, "_get", staticmethod(fake_get)), mock.patch("jobpilot_collector.runner.time.sleep") as pause:
            result = Collector(self.store).run_json_feed(self.policy())
        self.assertEqual(result["status"], "SUCCESS")
        self.assertEqual(result["inserted"], 50)
        self.assertEqual([url.split("offset=")[1] for url in requested], ["0", "20", "40"])
        self.assertEqual(pause.call_count, 2, "a pause between pages")

    def test_stops_at_the_budget_even_when_more_pages_exist(self) -> None:
        with mock.patch.object(Collector, "_get", staticmethod(lambda _p, _h, url: self.page(int(url.split("offset=")[1]), total=500))), \
                mock.patch("jobpilot_collector.runner.time.sleep"):
            result = Collector(self.store).run_json_feed(self.policy(max_requests_per_run=2))
        self.assertEqual(result["inserted"], 40)

    def test_page_urls_must_stay_on_the_allowlisted_host(self) -> None:
        with self.assertRaises(CollectionError) as caught:
            SourcePolicy.validate_url_host("https://evil.example/jobs", ("himalayas.app",))
        self.assertEqual(caught.exception.code, "SOURCE_HOST_NOT_ALLOWED")


if __name__ == "__main__":
    unittest.main()


class SmartRecruitersProvider(unittest.TestCase):
    """Posting API list response, shaped like developers.smartrecruiters.com/docs/endpoints."""

    def test_maps_postings_to_their_public_page_and_keeps_case_sensitive_ids(self) -> None:
        payload = {"offset": 0, "limit": 100, "totalFound": 3, "content": [
            {"id": "744000158616034", "name": "Senior Backend Software Engineer", "releasedDate": "2026-10-29T23:19:32.245Z",
             "company": {"identifier": "Wise", "name": "Wise"},
             "location": {"city": "Tallinn", "country": "ee", "remote": False, "hybrid": True},
             "function": {"label": "Engineering"}, "typeOfEmployment": {"label": "Full-time"}},
            {"id": "744000122509268", "name": "Sr. SW Engineer", "company": {"identifier": "Visa", "name": "Visa"},
             "location": {"fullLocation": "Remote, Nigeria", "remote": True}},
            {"id": "not-a-number", "name": "Broken", "company": {"identifier": "Visa"}},
            {"id": "1", "name": "Injected", "company": {"identifier": "evil.com/x?"}},
        ]}
        jobs = to_canonical("smartrecruiters", payload, company="Wise")
        self.assertEqual([job["id"] for job in jobs], ["744000158616034", "744000122509268"])
        first, second = jobs
        self.assertEqual(first["apply_url"], "https://jobs.smartrecruiters.com/Wise/744000158616034")
        self.assertEqual(first["work_mode"], "HYBRID")
        self.assertEqual(first["location"], "Tallinn, EE")
        self.assertEqual(first["description"], "Engineering · Full-time")
        self.assertEqual(second["work_mode"], "REMOTE")
        self.assertEqual(second["company"], "Visa")
        for job in jobs:
            canonical_ok(job)

    def test_feed_url_needs_a_safe_case_sensitive_identifier(self) -> None:
        self.assertEqual(feed_url("smartrecruiters", "BoschGroup"), "https://api.smartrecruiters.com/v1/companies/BoschGroup/postings?limit=100")
        for bad in (None, "", "../x", "a/b", "evil.com/x?", " Visa"):
            with self.assertRaises(ValueError):
                feed_url("smartrecruiters", bad)
        self.assertFalse(has_more_pages("smartrecruiters", {"totalFound": 500, "content": []}, 0, 100))

    def test_wrong_shape_is_rejected(self) -> None:
        from jobpilot_collector.providers import ProviderPayloadError
        with self.assertRaises(ProviderPayloadError):
            to_canonical("smartrecruiters", ["not", "an", "object"])
