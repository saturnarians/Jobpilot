"""Fail-closed adapter settings and per-source access policy."""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

ADAPTERS = ("httpx", "crawl4ai", "scrapling", "cloakbrowser")
_TRUE = {"1", "true", "yes", "on"}


def _parse_env_file(path: Path) -> dict[str, str]:
    """Read a deliberately small KEY=VALUE file; no shell evaluation occurs."""
    result: dict[str, str] = {}
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return result
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip()
        if key and key.replace("_", "").isalnum():
            result[key] = value.strip("\"'")
    return result


def local_settings_path() -> Path:
    """The CLI's local-only settings file; safe to exclude from version control."""
    configured = os.environ.get("JOBPILOT_ADAPTER_SETTINGS_FILE")
    if configured:
        return Path(configured).expanduser().resolve()
    return Path(__file__).resolve().parents[2] / ".env.adapters.local"


def _enabled(name: str, env: dict[str, str]) -> bool:
    return env.get(f"JOBPILOT_ADAPTER_{name.upper()}_ENABLED", "false").strip().lower() in _TRUE


@dataclass(frozen=True)
class AdapterSettings:
    """Optional engines are off by default, including in development."""
    environment: str = "production"
    dev_enable_optional_adapters: bool = False
    httpx_enabled: bool = True
    crawl4ai_enabled: bool = False
    scrapling_enabled: bool = False
    cloakbrowser_enabled: bool = False
    cloakbrowser_cdp_url: str | None = None
    timeout_seconds: float = 20.0
    max_response_bytes: int = 2_000_000

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> "AdapterSettings":
        if env is None:
            values = _parse_env_file(local_settings_path())
            # Real process environment always takes precedence over local CLI settings.
            values.update(os.environ)
        else:
            values = env
        environment = values.get("JOBPILOT_ENV", values.get("NODE_ENV", "production")).lower()
        dev_opt_in = values.get("JOBPILOT_DEV_ENABLE_OPTIONAL_ADAPTERS", "false").strip().lower() in _TRUE
        try:
            timeout = float(values.get("JOBPILOT_ADAPTER_TIMEOUT_SECONDS", "20"))
            max_bytes = int(values.get("JOBPILOT_ADAPTER_MAX_RESPONSE_BYTES", "2000000"))
        except ValueError as exc:
            raise ValueError("Adapter timeout and response-size settings must be numeric") from exc
        if timeout <= 0 or max_bytes <= 0:
            raise ValueError("Adapter timeout and response-size settings must be greater than zero")
        cdp_url = values.get("JOBPILOT_CLOAKBROWSER_CDP_URL", "").strip() or None
        return cls(
            environment=environment,
            dev_enable_optional_adapters=dev_opt_in,
            httpx_enabled=values.get("JOBPILOT_ADAPTER_HTTPX_ENABLED", "true").strip().lower() in _TRUE,
            crawl4ai_enabled=_enabled("crawl4ai", values),
            scrapling_enabled=_enabled("scrapling", values),
            cloakbrowser_enabled=_enabled("cloakbrowser", values),
            cloakbrowser_cdp_url=cdp_url,
            timeout_seconds=timeout,
            max_response_bytes=max_bytes,
        )

    def is_enabled(self, adapter: str) -> bool:
        if adapter not in ADAPTERS:
            return False
        enabled = bool(getattr(self, f"{adapter}_enabled"))
        if adapter == "httpx":
            return enabled
        # Dev mode is an extra opt-in, never a blanket permission bypass.
        return enabled and (self.environment != "development" or self.dev_enable_optional_adapters)


@dataclass(frozen=True)
class SourcePolicy:
    source_id: str
    permission_basis: str
    allowed_hosts: frozenset[str]
    terms_url: str
    terms_reviewed_at: str
    attribution: str

    def validate_url(self, url: str) -> str:
        parts = urlsplit(url)
        host = (parts.hostname or "").lower().rstrip(".")
        if parts.scheme != "https" or not host or host not in {h.lower().rstrip(".") for h in self.allowed_hosts}:
            raise ValueError("URL must use HTTPS and match an explicitly allowlisted source host")
        if parts.username or parts.password:
            raise ValueError("Credentials embedded in source URLs are not allowed")
        if not all((self.source_id.strip(), self.permission_basis.strip(), self.terms_url.strip(), self.terms_reviewed_at.strip(), self.attribution.strip())):
            raise ValueError("Source permission, terms review, and attribution must be documented")
        return host
