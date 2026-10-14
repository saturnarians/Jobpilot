"""Lazy-loaded fetch adapters. No browser/HTML dependency is required by default."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

from .config import ADAPTERS, AdapterSettings, SourcePolicy


@dataclass(frozen=True)
class PageResult:
    adapter: str
    url: str
    status_code: int
    text: str


def available_adapters(settings: AdapterSettings | None = None) -> dict[str, dict[str, Any]]:
    cfg = settings or AdapterSettings.from_env()
    return {
        name: {"enabled": cfg.is_enabled(name), "optional_dependency": name != "httpx"}
        for name in ADAPTERS
    }


def _check_final_url(url: str, policy: SourcePolicy) -> None:
    policy.validate_url(url)


async def fetch_page(url: str, *, adapter: str, policy: SourcePolicy,
                     settings: AdapterSettings | None = None) -> PageResult:
    """Fetch one page only after explicit feature and source-policy checks."""
    cfg = settings or AdapterSettings.from_env()
    if adapter not in ADAPTERS:
        raise ValueError(f"Unknown adapter: {adapter}")
    if not cfg.is_enabled(adapter):
        raise RuntimeError(f"Adapter '{adapter}' is disabled in JobPilot settings")
    policy.validate_url(url)

    if adapter == "httpx":
        import httpx
        async with httpx.AsyncClient(timeout=cfg.timeout_seconds, follow_redirects=False) as client:
            async with client.stream("GET", url, headers={"User-Agent": "JobPilot/1.0 (+authorized job-source collector)"}) as response:
                response.raise_for_status()
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    body.extend(chunk)
                    if len(body) > cfg.max_response_bytes:
                        raise ValueError("Source response exceeded configured size limit")
                encoding = response.encoding or "utf-8"
                return PageResult(adapter, str(response.url), response.status_code, bytes(body).decode(encoding, errors="replace"))

    if adapter == "crawl4ai":
        from crawl4ai import AsyncWebCrawler, BrowserConfig, CrawlerRunConfig
        async with AsyncWebCrawler(config=BrowserConfig(headless=True, verbose=False)) as crawler:
            result = await asyncio.wait_for(
                crawler.arun(url=url, config=CrawlerRunConfig(check_robots_txt=True)),
                timeout=cfg.timeout_seconds,
            )
        final_url = getattr(result, "url", None) or url
        _check_final_url(final_url, policy)
        if not getattr(result, "success", False):
            raise RuntimeError(getattr(result, "error_message", "Crawl4AI fetch failed"))
        text = str(getattr(result, "cleaned_html", None) or getattr(result, "markdown", None) or "")
        if len(text.encode("utf-8")) > cfg.max_response_bytes:
            raise ValueError("Rendered content exceeded configured size limit")
        return PageResult(adapter, final_url, int(getattr(result, "status_code", 200) or 200), text)

    if adapter == "scrapling":
        # Use the standard Fetcher, not StealthyFetcher or anti-bot bypass features.
        from scrapling.fetchers import Fetcher
        page = await asyncio.wait_for(asyncio.to_thread(Fetcher().get, url), timeout=cfg.timeout_seconds)
        final_url = str(getattr(page, "url", None) or url)
        _check_final_url(final_url, policy)
        status = int(getattr(page, "status", 200))
        if status >= 400:
            raise RuntimeError(f"Scrapling returned HTTP {status}")
        text = str(page.get_all_text(ignore_tags=("script", "style")))
        if len(text.encode("utf-8")) > cfg.max_response_bytes:
            raise ValueError("Parsed content exceeded configured size limit")
        return PageResult(adapter, final_url, status, text)

    # CloakBrowser is a browser runtime reached through its explicitly configured CDP URL.
    # No stealth/fingerprint manipulation is configured here. The runtime must be operated
    # only for sources whose written permission explicitly allows browser-based collection.
    if not cfg.cloakbrowser_cdp_url:
        raise RuntimeError("Set JOBPILOT_CLOAKBROWSER_CDP_URL to an authorized CloakBrowser CDP endpoint")
    from playwright.async_api import async_playwright
    async with async_playwright() as playwright:
        browser = await playwright.chromium.connect_over_cdp(cfg.cloakbrowser_cdp_url, timeout=int(cfg.timeout_seconds * 1000))
        try:
            context = browser.contexts[0] if browser.contexts else await browser.new_context()
            page = await context.new_page()

            async def guard_request(route: Any) -> None:
                request_url = route.request.url
                scheme = urlsplit(request_url).scheme.lower()
                if scheme in {"http", "https"}:
                    try:
                        policy.validate_url(request_url)
                    except ValueError:
                        await route.abort()
                        return
                elif scheme not in {"about", "data", "blob"}:
                    await route.abort()
                    return
                await route.continue_()

            try:
                # Apply a per-page allowlist before navigation so redirect hops and
                # cross-host subrequests are blocked before the browser sends them.
                await page.route("**/*", guard_request)
                response = await page.goto(url, wait_until="domcontentloaded", timeout=int(cfg.timeout_seconds * 1000))
                final_url = page.url
                _check_final_url(final_url, policy)
                status = response.status if response else 200
                if status >= 400:
                    raise RuntimeError(f"CloakBrowser returned HTTP {status}")
                text = await page.locator("body").inner_text(timeout=int(cfg.timeout_seconds * 1000))
                if len(text.encode("utf-8")) > cfg.max_response_bytes:
                    raise ValueError("Rendered content exceeded configured size limit")
                return PageResult(adapter, final_url, status, text)
            finally:
                await page.close()
        finally:
            await browser.close()
