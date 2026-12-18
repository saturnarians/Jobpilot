from __future__ import annotations

import re

from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse
import hashlib
import json
from datetime import datetime, timezone


class CollectionError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class SourcePolicy:
    source_id: str
    name: str
    feed_url: str
    permission_basis: str
    attribution: str
    allowed_hosts: tuple[str, ...]
    terms_url: str | None = None
    terms_reviewed_at: str | None = None
    enabled: bool = False
    max_requests_per_run: int = 1
    min_interval_seconds: int = 300
    timeout_seconds: float = 10.0
    max_response_bytes: int = 2_000_000
    max_records_per_response: int = 500
    retention_days: int = 30
    # Which official API this is (providers.PROVIDERS); "jobpilot" is the generic canonical JSON feed.
    provider: str = "jobpilot"
    # Employer name for single-company boards (Lever and Ashby responses do not include it).
    company: str | None = None
    # The provider's board slug, used to build provider-hosted job links when an employer link is unusable.
    board: str | None = None

    @staticmethod
    def validate_url_host(url: str, hosts: tuple[str, ...]) -> None:
        """Refuses any request URL outside the source's allowlisted hosts (pages included)."""
        hostname = (urlparse(url).hostname or "").lower()
        if hostname not in {host.lower() for host in hosts}:
            raise CollectionError("SOURCE_HOST_NOT_ALLOWED", "Source host is not allowlisted.")

    def validate(self, *, allow_loopback_http: bool = False) -> None:
        parsed = urlparse(self.feed_url)
        loopback = parsed.hostname in {"localhost", "127.0.0.1", "::1"}
        if parsed.scheme != "https" and not (allow_loopback_http and loopback and parsed.scheme == "http"):
            raise CollectionError("SOURCE_URL_SCHEME", "Source feed URL must use HTTPS.")
        if not parsed.hostname or parsed.username or parsed.password:
            raise CollectionError("SOURCE_URL_INVALID", "Source feed URL is invalid.")
        if parsed.hostname.lower() not in {host.lower() for host in self.allowed_hosts}:
            raise CollectionError("SOURCE_HOST_NOT_ALLOWED", "Source host is not allowlisted.")
        if not self.permission_basis.strip() or not self.attribution.strip():
            raise CollectionError("SOURCE_POLICY_INCOMPLETE", "Permission basis and attribution are required.")
        if self.enabled and (not self.terms_url or not self.terms_reviewed_at):
            raise CollectionError("SOURCE_TERMS_REVIEW_REQUIRED", "Enabled sources require a terms URL and review timestamp.")
        if self.terms_url:
            terms = urlparse(self.terms_url)
            terms_loopback = terms.hostname in {"localhost", "127.0.0.1", "::1"}
            if terms.scheme != "https" and not (allow_loopback_http and terms_loopback and terms.scheme == "http"):
                raise CollectionError("SOURCE_TERMS_URL_INVALID", "Terms URL must use HTTPS.")
            if not terms.hostname or terms.username or terms.password:
                raise CollectionError("SOURCE_TERMS_URL_INVALID", "Terms URL is invalid.")
        if self.terms_reviewed_at:
            try:
                datetime.fromisoformat(self.terms_reviewed_at.replace("Z", "+00:00"))
            except ValueError as exc:
                raise CollectionError("SOURCE_TERMS_DATE_INVALID", "Terms review timestamp must be ISO-8601.") from exc
        if not 1 <= self.max_requests_per_run <= 100:
            raise CollectionError("SOURCE_QUOTA_INVALID", "Source request budget must be between 1 and 100.")
        if self.timeout_seconds <= 0 or self.max_response_bytes < 1 or self.max_records_per_response < 1 or self.min_interval_seconds < 0 or (self.min_interval_seconds == 0 and not allow_loopback_http) or not 1 <= self.retention_days <= 3650:
            raise CollectionError("SOURCE_LIMIT_INVALID", "Timeout, interval, retention, response-size, and record limits are invalid.")


@dataclass(frozen=True)
class NormalizedJob:
    external_id: str
    title: str
    company: str
    location: str | None
    work_mode: str
    description: str | None
    apply_url: str
    source_url: str
    posted_at: str | None
    content_hash: str
    # Pay range (pay.py): from the source's own fields (STRUCTURED) or read from the description (TEXT).
    pay_min: float | None = None
    pay_max: float | None = None
    pay_currency: str | None = None
    pay_period: str | None = None
    pay_source: str | None = None
    # A logo the feed sends with the job (companies.py); only from hosts JobPilot downloads logos from.
    company_logo: str | None = None


def normalize_job(raw: Any, *, allowed_hosts: tuple[str, ...], allow_loopback_http: bool = False) -> NormalizedJob:
    if not isinstance(raw, dict):
        raise CollectionError("JOB_INVALID", "Each feed record must be an object.")

    def required(name: str, max_len: int) -> str:
        value = raw.get(name)
        if not isinstance(value, str) or not value.strip() or len(value.strip()) > max_len:
            raise CollectionError("JOB_INVALID", f"Field {name} must be a non-empty string of at most {max_len} characters.")
        return value.strip()

    def optional(name: str, max_len: int) -> str | None:
        value = raw.get(name)
        if value is None or value == "":
            return None
        if not isinstance(value, str) or len(value.strip()) > max_len:
            raise CollectionError("JOB_INVALID", f"Field {name} must be a string of at most {max_len} characters.")
        return value.strip() or None

    def safe_url(value: str, field: str) -> str:
        parsed = urlparse(value)
        loopback = parsed.hostname in {"localhost", "127.0.0.1", "::1"}
        if parsed.scheme != "https" and not (allow_loopback_http and loopback and parsed.scheme == "http"):
            raise CollectionError("JOB_URL_INVALID", f"{field} must use HTTPS.")
        if not parsed.hostname or parsed.username or parsed.password:
            raise CollectionError("JOB_URL_INVALID", f"{field} is invalid.")
        # These URLs are stored, not fetched by the collector. The feed endpoint itself
        # is allowlisted separately; do not incorrectly reject legitimate external apply pages.
        return value

    external_id = required("id", 200)
    title = required("title", 300)
    company = required("company", 300)
    apply_url = safe_url(required("apply_url", 2048), "apply_url")
    source_url = safe_url(required("source_url", 2048), "source_url")
    work_mode = str(raw.get("work_mode") or "UNKNOWN").upper()
    if work_mode not in {"REMOTE", "HYBRID", "ONSITE", "UNKNOWN"}:
        work_mode = "UNKNOWN"
    posted_at = optional("posted_at", 64)
    if posted_at:
        try:
            # Require an ISO-8601 timestamp; preserve the supplied string for provenance.
            datetime.fromisoformat(posted_at.replace("Z", "+00:00"))
        except ValueError as exc:
            raise CollectionError("JOB_DATE_INVALID", "posted_at must be an ISO-8601 timestamp.") from exc
    description = optional("description", 30_000)
    canonical = {
        "id": external_id, "title": title, "company": company,
        "location": optional("location", 300), "work_mode": work_mode,
        "description": description, "apply_url": apply_url,
        "source_url": source_url, "posted_at": posted_at,
    }
    digest = hashlib.sha256(json.dumps(canonical, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    from .pay import from_record  # local import: pay.py has no dependency on models
    from .companies import is_logo_url  # local import: companies.py imports the store, which imports models
    pay = from_record(raw, description) or {}
    logo = raw.get("company_logo")
    return NormalizedJob(
        external_id=external_id, title=title, company=company,
        location=canonical["location"], work_mode=work_mode,
        description=description, apply_url=apply_url, source_url=source_url,
        posted_at=posted_at, content_hash=digest,
        pay_min=pay.get("min"), pay_max=pay.get("max"), pay_currency=pay.get("currency"),
        pay_period=pay.get("period"), pay_source=pay.get("source"),
        company_logo=logo if is_logo_url(logo) else None,
    )


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


_COMPANY_SUFFIX = re.compile(r"\b(inc|incorporated|ltd|limited|llc|plc|gmbh|ag|sa|sas|bv|corp|corporation|co|company|technologies|labs?|hq)\b")


def dedupe_key(company: str, title: str) -> str:
    """Same employer + same title = the same opening listed by two sources ("Acme, Inc." ~ "acme").

    Location is left out on purpose: aggregators word it differently ("Nigeria, Kenya" vs "Remote - EMEA").
    The listing only collapses rows from *different* sources, so two real openings with the same title at one
    employer (Lagos and Berlin, say) both stay.
    """
    def normal(value: str) -> str:
        value = re.sub(r"[^a-z0-9]+", " ", value.lower())
        return re.sub(r"\s+", " ", value).strip()
    company_key = " ".join(_COMPANY_SUFFIX.sub(" ", normal(company)).split()) or normal(company)
    return f"{company_key}|{normal(title)}"
