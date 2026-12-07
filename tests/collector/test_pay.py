from __future__ import annotations

import sqlite3
import tempfile
import unittest
from pathlib import Path

from jobpilot_collector.models import normalize_job
from jobpilot_collector.pay import parse_pay_text, period_from, structured
from jobpilot_collector.providers import feed_url, to_canonical
from jobpilot_collector.store import JobStore

ROOT = Path(__file__).resolve().parents[2]


class PayTextTests(unittest.TestCase):
    def check(self, text: str, expected: tuple | None) -> None:
        pay = parse_pay_text(text)
        got = None if pay is None else (pay["min"], pay["max"], pay["currency"], pay["period"])
        self.assertEqual(got, expected, text)

    def test_real_ranges_in_several_currencies(self) -> None:
        self.check("The base salary range for this role is $120,000 - $150,000 USD per year.", (120000, 150000, "USD", "YEAR"))
        self.check("Compensation: £50k–£65k plus equity", (50000, 65000, "GBP", "YEAR"))
        self.check("Salary: €60.000 - €75.000 gross per annum", (60000, 75000, "EUR", "YEAR"))
        self.check("The OTE for this role is USD 90,000 to 110,000", (90000, 110000, "USD", "YEAR"))
        self.check("Salary: ₦6,000,000 - ₦9,000,000 per annum", (6000000, 9000000, "NGN", "YEAR"))

    def test_hourly_and_single_amounts_need_a_period(self) -> None:
        self.check("Pay range: $45 - $60 per hour", (45, 60, "USD", "HOUR"))
        self.check("Hourly rate $25/hr", (25, 25, "USD", "HOUR"))
        self.check("Salary of $95,000 is negotiable", None)  # one amount, no "per year": not trusted

    def test_pay_zones_merge_into_one_range(self) -> None:
        self.check("Annual base salary. NYC: $150,000—$180,000. SF: $160,000—$195,000.", (150000, 195000, "USD", "YEAR"))

    def test_numbers_that_are_not_pay(self) -> None:
        for text in ["We raised $100M in Series C funding.", "Includes a 401(k) match and a $2,000 learning budget.",
                     "Revenue of $5,000,000 annually", "Salary: competitive", "10+ years of experience with $ signs in bash",
                     "Our customers saved $3,000 - $8,000 per year", ""]:
            self.check(text, None)


class StructuredPayTests(unittest.TestCase):
    def test_provider_intervals(self) -> None:
        self.assertEqual(period_from("1 YEAR"), "YEAR")
        self.assertEqual(period_from("per-year-salary"), "YEAR")
        self.assertEqual(period_from("per-hour-wage"), "HOUR")
        self.assertEqual(period_from("monthly"), "MONTH")
        self.assertIsNone(period_from("NONE"))

    def test_validation(self) -> None:
        self.assertEqual(structured(87000, 81000, "usd", "1 YEAR")["min"], 81000, "min and max are put in order")
        self.assertEqual(structured(2000, 2500, "USD", "fortnightly")["max"], 65000, "fortnightly amounts are shown per year")
        self.assertIsNone(structured(None, None, "USD", "annual"))
        self.assertIsNone(structured(20, 500000, "USD", "annual"), "a 25x spread is a data accident")
        self.assertIsNone(structured(90000, 100000, "dollars", "annual")["currency"], "only ISO codes are kept")


class ProviderPayTests(unittest.TestCase):
    def test_ashby_asks_for_compensation_and_reads_the_salary_component(self) -> None:
        self.assertIn("includeCompensation=true", feed_url("ashby", "acme"))
        job = {"id": "a1", "title": "Engineer", "isListed": True, "location": "Lagos", "jobUrl": "https://jobs.ashbyhq.com/acme/a1",
               "applyUrl": "https://jobs.ashbyhq.com/acme/a1/application", "publishedAt": "2026-11-01T00:00:00Z",
               "compensation": {"summaryComponents": [
                   {"compensationType": "EquityPercentage", "interval": "NONE", "currencyCode": None, "minValue": 0.1, "maxValue": 0.2},
                   {"compensationType": "Salary", "interval": "1 YEAR", "currencyCode": "USD", "minValue": 81000, "maxValue": 87000}]}}
        [record] = to_canonical("ashby", {"jobs": [job]}, company="Acme")
        self.assertEqual(record["pay"], {"min": 81000, "max": 87000, "currency": "USD", "period": "1 YEAR"})

    def test_lever_himalayas_and_jobicy_structured_fields(self) -> None:
        [lever] = to_canonical("lever", [{"id": "l1", "text": "Engineer", "hostedUrl": "https://jobs.lever.co/acme/l1", "createdAt": 1730000000000,
                                          "salaryRange": {"min": 108097, "max": 135121, "currency": "USD", "interval": "per-year-salary"}}], company="Acme")
        self.assertEqual(lever["pay"]["max"], 135121)
        [himalayas] = to_canonical("himalayas", {"jobs": [{"guid": "https://himalayas.app/j/1", "title": "Dev", "companyName": "X", "applicationLink": "https://x.co/apply",
                                                           "minSalary": 40000, "maxSalary": 60000, "currency": "EUR", "salaryPeriod": "annual"}]})
        self.assertEqual(himalayas["pay"]["currency"], "EUR")
        [jobicy] = to_canonical("jobicy", {"jobs": [{"id": 9, "url": "https://jobicy.com/jobs/9", "jobTitle": "Dev", "companyName": "Y",
                                                     "annualSalaryMin": 70000, "annualSalaryMax": 90000, "salaryCurrency": "USD"}]})
        self.assertEqual((jobicy["pay"]["min"], jobicy["pay"]["period"]), (70000, "annual"))
        [none] = to_canonical("lever", [{"id": "l2", "text": "Engineer", "hostedUrl": "https://jobs.lever.co/acme/l2", "salaryRange": None}], company="Acme")
        self.assertIsNone(none["pay"])

    def test_normalize_prefers_structured_pay_and_falls_back_to_text(self) -> None:
        base = {"id": "1", "title": "Engineer", "company": "Acme", "apply_url": "https://a.co/1", "source_url": "https://a.co/1"}
        with_fields = normalize_job({**base, "description": "Salary $10 - $20 per hour", "pay": {"min": 100000, "max": 120000, "currency": "USD", "period": "per-year-salary"}}, allowed_hosts=())
        self.assertEqual((with_fields.pay_min, with_fields.pay_source), (100000, "STRUCTURED"))
        from_text = normalize_job({**base, "description": "Base salary: $130,000 - $160,000 per year."}, allowed_hosts=())
        self.assertEqual((from_text.pay_max, from_text.pay_period, from_text.pay_source), (160000, "YEAR", "TEXT"))
        nothing = normalize_job({**base, "description": "Great team."}, allowed_hosts=())
        self.assertIsNone(nothing.pay_min)


class StorePayTests(unittest.TestCase):
    def test_pay_is_saved_and_updated(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            database = str(Path(directory) / "jobs.sqlite")
            store = JobStore(database, ROOT / "packages" / "persistence" / "migrations")
            store.connection.execute("""INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at)
                VALUES ('s','S','https://a.co/feed','test','S','["a.co"]',1,'2026-01-01','2026-01-01')""")
            base = {"id": "1", "title": "Engineer", "company": "Acme", "apply_url": "https://a.co/1", "source_url": "https://a.co/1"}
            store.save_jobs("s", [normalize_job({**base, "description": "Salary: £50k - £60k per year"}, allowed_hosts=())])
            store.save_jobs("s", [normalize_job({**base, "description": "Salary: £55k - £70k per year"}, allowed_hosts=())])
            row = sqlite3.connect(database).execute("SELECT pay_min, pay_max, pay_currency, pay_period, pay_source FROM jobs").fetchone()
            self.assertEqual(row, (55000.0, 70000.0, "GBP", "YEAR", "TEXT"))
            store.close()


if __name__ == "__main__":
    unittest.main()
