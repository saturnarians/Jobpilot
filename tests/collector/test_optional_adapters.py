import unittest
from jobpilot_collector.adapters import AdapterSettings, SourcePolicy, available_adapters


POLICY = SourcePolicy(
    source_id="fixture-source",
    permission_basis="Written permission recorded for fixture test",
    allowed_hosts=frozenset({"jobs.example.test"}),
    terms_url="https://jobs.example.test/terms",
    terms_reviewed_at="2026-10-14T00:00:00Z",
    attribution="Jobs supplied by fixture source",
)


class AdapterSettingsTests(unittest.TestCase):
    def test_optional_adapters_default_off(self):
        cfg = AdapterSettings.from_env({"JOBPILOT_ENV": "production"})
        self.assertTrue(cfg.is_enabled("httpx"))
        self.assertFalse(cfg.is_enabled("crawl4ai"))
        self.assertFalse(cfg.is_enabled("scrapling"))
        self.assertFalse(cfg.is_enabled("cloakbrowser"))

    def test_optional_adapters_need_settings_and_dev_opt_in(self):
        cfg = AdapterSettings.from_env({
            "JOBPILOT_ENV": "development",
            "JOBPILOT_ADAPTER_CRAWL4AI_ENABLED": "true",
        })
        self.assertFalse(cfg.is_enabled("crawl4ai"))
        cfg = AdapterSettings.from_env({
            "JOBPILOT_ENV": "development",
            "JOBPILOT_DEV_ENABLE_OPTIONAL_ADAPTERS": "true",
            "JOBPILOT_ADAPTER_CRAWL4AI_ENABLED": "true",
        })
        self.assertTrue(cfg.is_enabled("crawl4ai"))

    def test_production_can_explicitly_enable_optional_adapter(self):
        cfg = AdapterSettings.from_env({
            "JOBPILOT_ENV": "production",
            "JOBPILOT_ADAPTER_SCRAPLING_ENABLED": "true",
        })
        self.assertTrue(cfg.is_enabled("scrapling"))

    def test_source_policy_requires_https_and_exact_host(self):
        self.assertEqual(POLICY.validate_url("https://jobs.example.test/list"), "jobs.example.test")
        for url in ("http://jobs.example.test/list", "https://evil.example.test/list", "https://user:pass@jobs.example.test/"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                POLICY.validate_url(url)

    def test_availability_reports_feature_flags_without_importing_extras(self):
        cfg = AdapterSettings.from_env({"JOBPILOT_ENV": "production"})
        status = available_adapters(cfg)
        self.assertEqual(set(status), {"httpx", "crawl4ai", "scrapling", "cloakbrowser"})
        self.assertTrue(status["httpx"]["enabled"])
        self.assertFalse(status["cloakbrowser"]["enabled"])


if __name__ == "__main__":
    unittest.main()

class SettingsValidationTests(unittest.TestCase):
    def test_invalid_timeout_and_size_are_rejected(self):
        for env in (
            {"JOBPILOT_ADAPTER_TIMEOUT_SECONDS": "0"},
            {"JOBPILOT_ADAPTER_TIMEOUT_SECONDS": "not-a-number"},
            {"JOBPILOT_ADAPTER_MAX_RESPONSE_BYTES": "-1"},
        ):
            with self.subTest(env=env), self.assertRaises(ValueError):
                AdapterSettings.from_env(env)
