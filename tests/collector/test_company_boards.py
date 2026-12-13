"""Company-subdomain boards: Personio (documented XML feed) and the opt-in Breezy, BambooHR and Recruitee JSON."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx

from jobpilot_collector.collect_all import load_registry
from jobpilot_collector.models import SourcePolicy, normalize_job
from jobpilot_collector.providers import ProviderPayloadError, allowed_hosts, feed_url, parse_payload, to_canonical
from jobpilot_collector.runner import Collector
from jobpilot_collector.store import JobStore

ROOT = Path(__file__).resolve().parents[2]

PERSONIO_XML = b"""<?xml version="1.0" encoding="UTF-8"?>
<workzag-jobs>
  <position>
    <id>2623782</id>
    <subcompany>Teamative GmbH</subcompany>
    <office>Berlin</office>
    <additionalOffices><office>Remote</office><office>Berlin</office></additionalOffices>
    <department>Tech</department>
    <name>Backend Engineer (TypeScript)</name>
    <jobDescriptions>
      <jobDescription><name>Your tasks</name><value><![CDATA[<p>Build &amp; run <b>APIs</b></p><ul><li>Postgres</li></ul>]]></value></jobDescription>
      <jobDescription><name>Your profile</name><value><![CDATA[<p>3+ years</p>]]></value></jobDescription>
    </jobDescriptions>
    <employmentType>permanent</employmentType>
    <schedule>full-time</schedule>
    <createdAt>2026-11-20T09:00:00+00:00</createdAt>
  </position>
  <position><id>not-a-number</id><name>Broken</name></position>
</workzag-jobs>"""


def valid(record: dict) -> None:
    normalize_job(record, allowed_hosts=("example.com",))


class PersonioFeed(unittest.TestCase):
    def test_parses_positions_into_jobs_with_their_public_page(self) -> None:
        [job] = to_canonical("personio", parse_payload("personio", PERSONIO_XML), company="Teamative", board="teamative")
        self.assertEqual(job["id"], "2623782")
        self.assertEqual(job["apply_url"], "https://teamative.jobs.personio.de/job/2623782")
        self.assertEqual(job["location"], "Berlin, Remote")
        self.assertEqual(job["work_mode"], "REMOTE")
        self.assertIn("Your tasks\nBuild & run APIs", job["description"])
        self.assertIn("Your profile\n3+ years", job["description"])
        self.assertEqual(job["posted_at"], "2026-11-20T09:00:00+00:00")
        valid(job)

    def test_refuses_dtds_entities_and_broken_xml(self) -> None:
        bomb = b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;">]><workzag-jobs><position><name>&b;</name></position></workzag-jobs>'
        for body in (bomb, b"<workzag-jobs><position>", b'<!DOCTYPE html><html></html>'):
            with self.assertRaises(ProviderPayloadError):
                parse_payload("personio", body)

    def test_feed_and_hosts_follow_the_company_subdomain_only(self) -> None:
        self.assertEqual(feed_url("personio", "teamative"), "https://teamative.jobs.personio.de/xml?language=en")
        self.assertEqual(allowed_hosts("personio", "teamative"), ("teamative.jobs.personio.de",))
        for bad in ("evil.com/x", "a.b", "Teamative", "-x", "x_y", "", None):
            with self.assertRaises(ValueError, msg=str(bad)):
                feed_url("personio", bad)
            self.assertEqual(allowed_hosts("personio", bad), ())

    def test_collector_stores_personio_jobs_end_to_end(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        store = JobStore(str(Path(directory.name) / "jobs.sqlite"), ROOT / "packages" / "persistence" / "migrations")
        self.addCleanup(store.close)
        policy = SourcePolicy(source_id="personio-teamative", name="Teamative", feed_url=feed_url("personio", "teamative"), provider="personio",
                              board="teamative", company="Teamative", permission_basis="Documented XML feed", attribution="Teamative (Personio)",
                              allowed_hosts=allowed_hosts("personio", "teamative"), terms_url="https://developer.personio.de/docs/integration-of-open-positions",
                              terms_reviewed_at="2026-12-12T00:00:00Z", enabled=True, max_requests_per_run=1, min_interval_seconds=3600)
        response = httpx.Response(200, content=PERSONIO_XML, headers={"content-type": "application/xml"},
                                  request=httpx.Request("GET", policy.feed_url))
        with mock.patch.object(Collector, "_get", staticmethod(lambda _p, _h, _u: response)):
            result = Collector(store).run_json_feed(policy)
        self.assertEqual(result["status"], "SUCCESS", result)
        self.assertEqual(result["inserted"], 1)


class OptInBoards(unittest.TestCase):
    def test_breezy_list_maps_to_the_posting_page(self) -> None:
        payload = [
            {"id": "2d3309664253", "name": "Bespoke Assembly Lead", "url": "https://bold.breezy.hr/p/2d3309664253-bespoke-assembly",
             "published_date": "2026-11-01T10:00:00.000Z", "type": {"name": "Full-Time"}, "location": {"name": "Lagos, NG", "is_remote": False},
             "department": "Operations", "company": {"name": "Bold"}},
            {"id": "x", "name": "Elsewhere", "url": "https://evil.example/p/x"},
        ]
        [job] = to_canonical("breezy", payload, board="bold")
        self.assertEqual((job["company"], job["location"], job["description"]), ("Bold", "Lagos, NG", "Operations · Full-Time"))
        valid(job)

    def test_bamboohr_list_maps_to_the_careers_page(self) -> None:
        payload = {"meta": {"totalCount": 2}, "result": [
            {"id": "249", "jobOpeningName": "Sales Specialist", "departmentLabel": "Sales", "location": {"city": "Provo", "state": "Utah"}, "isRemote": None},
            {"id": "abc", "jobOpeningName": "Broken"}]}
        [job] = to_canonical("bamboohr", payload, company="Alliance Global", board="agbl")
        self.assertEqual((job["apply_url"], job["location"]), ("https://agbl.bamboohr.com/careers/249", "Provo, Utah"))
        valid(job)

    def test_recruitee_offers_keep_descriptions(self) -> None:
        payload = {"offers": [{"id": 42, "slug": "aml-branch-manager", "title": "AML Branch Manager", "company_name": "bunq",
                               "description": "<p>Lead <b>AML</b></p>", "requirements": "<p>5 years</p>", "location": "Bucharest, Romania",
                               "remote": False, "hybrid": True, "published_at": "2026-05-29 09:45:21 UTC"},
                              {"slug": "../../x", "title": "Injected"}]}
        [job] = to_canonical("recruitee", payload, board="bunq")
        self.assertEqual(job["apply_url"], "https://bunq.recruitee.com/o/aml-branch-manager")
        self.assertEqual(job["work_mode"], "HYBRID")
        self.assertEqual(job["description"], "Lead AML\n\n5 years")
        valid(job)

    def test_operator_enabled_boards_record_their_basis(self) -> None:
        document = json.loads((ROOT / "services/collector/sources/registry.json").read_text(encoding="utf-8"))
        for name in ("breezy", "bamboohr", "recruitee"):
            self.assertIs(document["providers"][name]["enabled"], True, name)
            self.assertIn("Enabled by the operator", document["providers"][name]["permission_basis"])
        self.assertNotIn("enabled", document["providers"]["personio"])
        policies = {source.policy.source_id: source.policy for source in load_registry()}
        self.assertTrue(policies["personio-chrono24"].enabled)
        self.assertEqual(policies["personio-chrono24"].allowed_hosts, ("chrono24.jobs.personio.de",))
        for source_id, host in (("breezy-bold", "bold.breezy.hr"), ("bamboohr-agbl", "agbl.bamboohr.com"), ("recruitee-bunq", "bunq.recruitee.com")):
            self.assertTrue(policies[source_id].enabled, source_id)
            self.assertEqual(policies[source_id].allowed_hosts, (host,))


if __name__ == "__main__":
    unittest.main()
