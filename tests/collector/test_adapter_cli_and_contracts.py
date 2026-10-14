import asyncio
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from jobpilot_collector.adapters import AdapterSettings, SourcePolicy, fetch_page
from jobpilot_collector.adapters.cli import main

POLICY = SourcePolicy(
    source_id="fixture-source",
    permission_basis="Written permission recorded for local fixture",
    allowed_hosts=frozenset({"jobs.example.test"}),
    terms_url="https://jobs.example.test/terms",
    terms_reviewed_at="2026-10-14T00:00:00Z",
    attribution="Fixture jobs",
)
URL = "https://jobs.example.test/jobs"


class CliTests(unittest.TestCase):
    def test_enable_and_disable_persist_flags_without_dependencies(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / ".env.adapters.local"
            with patch.dict(os.environ, {"JOBPILOT_ENV": "production"}, clear=True):
                self.assertEqual(main(["--settings-file", str(path), "enable", "scrapling"]), 0)
                cfg = AdapterSettings.from_env({**_read(path), "JOBPILOT_ENV": "production"})
                self.assertTrue(cfg.is_enabled("scrapling"))
                self.assertEqual(main(["--settings-file", str(path), "disable", "scrapling"]), 0)
                cfg = AdapterSettings.from_env({**_read(path), "JOBPILOT_ENV": "production"})
                self.assertFalse(cfg.is_enabled("scrapling"))

    def test_development_enable_requires_second_opt_in(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "settings.env"
            with patch.dict(os.environ, {"JOBPILOT_ENV": "development"}, clear=True):
                self.assertEqual(main(["--settings-file", str(path), "enable", "crawl4ai"]), 2)
                self.assertEqual(main(["--settings-file", str(path), "enable", "crawl4ai", "--dev-opt-in"]), 0)
                cfg = AdapterSettings.from_env({**_read(path), "JOBPILOT_ENV": "development"})
                self.assertTrue(cfg.is_enabled("crawl4ai"))


def _read(path: Path) -> dict[str, str]:
    result = {}
    for line in path.read_text().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            result[key] = value
    return result


class AdapterContractTests(unittest.IsolatedAsyncioTestCase):
    def settings(self, adapter: str, **extra: str) -> AdapterSettings:
        env = {"JOBPILOT_ENV": "production", f"JOBPILOT_ADAPTER_{adapter.upper()}_ENABLED": "true", **extra}
        return AdapterSettings.from_env(env)

    async def test_policy_rejection_happens_before_optional_import(self):
        cfg = self.settings("scrapling")
        with patch.dict(sys.modules, {"scrapling": None, "scrapling.fetchers": None}):
            with self.assertRaisesRegex(ValueError, "allowlisted"):
                await fetch_page("https://evil.example.test/jobs", adapter="scrapling", policy=POLICY, settings=cfg)

    async def test_httpx_adapter_contract_with_mocked_stream(self):
        class Response:
            url = URL
            status_code = 200
            encoding = "utf-8"
            async def __aenter__(self): return self
            async def __aexit__(self, *args): return False
            def raise_for_status(self): pass
            async def aiter_bytes(self):
                yield b"fixture "
                yield b"jobs"
        class Client:
            def __init__(self, **kwargs):
                self.kwargs = kwargs
            async def __aenter__(self): return self
            async def __aexit__(self, *args): return False
            def stream(self, *args, **kwargs): return Response()
        fake_httpx = types.ModuleType("httpx")
        fake_httpx.AsyncClient = Client
        with patch.dict(sys.modules, {"httpx": fake_httpx}):
            result = await fetch_page(URL, adapter="httpx", policy=POLICY, settings=self.settings("httpx"))
        self.assertEqual(result.text, "fixture jobs")
        self.assertEqual(result.status_code, 200)

    async def test_httpx_size_limit_is_enforced(self):
        class Response:
            url = URL
            status_code = 200
            encoding = "utf-8"
            async def __aenter__(self): return self
            async def __aexit__(self, *args): return False
            def raise_for_status(self): pass
            async def aiter_bytes(self): yield b"0123456789"
        class Client:
            def __init__(self, **kwargs): pass
            async def __aenter__(self): return self
            async def __aexit__(self, *args): return False
            def stream(self, *args, **kwargs): return Response()
        fake_httpx = types.ModuleType("httpx")
        fake_httpx.AsyncClient = Client
        cfg = AdapterSettings.from_env({"JOBPILOT_ENV": "production", "JOBPILOT_ADAPTER_HTTPX_ENABLED": "true", "JOBPILOT_ADAPTER_MAX_RESPONSE_BYTES": "5"})
        with patch.dict(sys.modules, {"httpx": fake_httpx}):
            with self.assertRaisesRegex(ValueError, "size limit"):
                await fetch_page(URL, adapter="httpx", policy=POLICY, settings=cfg)

    async def test_scrapling_adapter_contract_with_mocked_fetcher(self):
        class Page:
            url = URL
            status = 200
            def get_all_text(self, **kwargs): return "Fixture role"
        class Fetcher:
            def get(self, url): return Page()
        scrapling = types.ModuleType("scrapling")
        fetchers = types.ModuleType("scrapling.fetchers")
        fetchers.Fetcher = Fetcher
        scrapling.fetchers = fetchers
        with patch.dict(sys.modules, {"scrapling": scrapling, "scrapling.fetchers": fetchers}):
            result = await fetch_page(URL, adapter="scrapling", policy=POLICY, settings=self.settings("scrapling"))
        self.assertEqual(result.text, "Fixture role")
        self.assertEqual(result.adapter, "scrapling")

    async def test_crawl4ai_adapter_contract_with_mocked_crawler(self):
        class Result:
            url = URL
            success = True
            status_code = 200
            cleaned_html = "<h1>Fixture role</h1>"
            markdown = None
        class Crawler:
            def __init__(self, **kwargs): pass
            async def __aenter__(self): return self
            async def __aexit__(self, *args): return False
            async def arun(self, **kwargs): return Result()
        class BrowserConfig:
            def __init__(self, **kwargs): pass
        class CrawlerRunConfig:
            def __init__(self, **kwargs): self.kwargs = kwargs
        crawl = types.ModuleType("crawl4ai")
        crawl.AsyncWebCrawler = Crawler
        crawl.BrowserConfig = BrowserConfig
        crawl.CrawlerRunConfig = CrawlerRunConfig
        with patch.dict(sys.modules, {"crawl4ai": crawl}):
            result = await fetch_page(URL, adapter="crawl4ai", policy=POLICY, settings=self.settings("crawl4ai"))
        self.assertEqual(result.text, "<h1>Fixture role</h1>")
        self.assertEqual(result.status_code, 200)

    async def test_cloakbrowser_adapter_contract_with_mocked_cdp_runtime(self):
        class Response:
            status = 200
        class Locator:
            async def inner_text(self, **kwargs): return "Fixture role"
        page_instances = []
        class RouteRequest:
            def __init__(self, url): self.url = url
        class Route:
            def __init__(self, url):
                self.request = RouteRequest(url)
                self.aborted = False
                self.continued = False
            async def abort(self): self.aborted = True
            async def continue_(self): self.continued = True
        class Page:
            url = URL
            async def route(self, pattern, handler): self.route_handler = handler
            async def goto(self, *args, **kwargs):
                self.blocked_route = Route("https://evil.example.test/redirect-target")
                await self.route_handler(self.blocked_route)
                return Response()
            def locator(self, selector): return Locator()
            async def close(self): pass
        class Context:
            async def new_page(self):
                page = Page()
                page_instances.append(page)
                return page
        class Browser:
            contexts = [Context()]
            async def close(self): pass
        class Chromium:
            async def connect_over_cdp(self, *args, **kwargs): return Browser()
        class Playwright:
            chromium = Chromium()
            async def __aenter__(self): return self
            async def __aexit__(self, *args): return False
        module = types.ModuleType("playwright.async_api")
        module.async_playwright = lambda: Playwright()
        with patch.dict(sys.modules, {"playwright": types.ModuleType("playwright"), "playwright.async_api": module}):
            cfg = self.settings("cloakbrowser", JOBPILOT_CLOAKBROWSER_CDP_URL="http://127.0.0.1:9222")
            result = await fetch_page(URL, adapter="cloakbrowser", policy=POLICY, settings=cfg)
        self.assertEqual(result.text, "Fixture role")
        self.assertEqual(result.adapter, "cloakbrowser")
        self.assertTrue(page_instances[0].blocked_route.aborted)


if __name__ == "__main__":
    unittest.main()
