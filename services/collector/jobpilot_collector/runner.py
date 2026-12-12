from __future__ import annotations

import json
import time
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any

import httpx

from .models import CollectionError, SourcePolicy, normalize_job, utc_now
from .providers import ProviderPayloadError, feed_url as provider_feed_url, has_more_pages, parse_payload, to_canonical
from .store import JobStore


class Collector:
    def __init__(self, store: JobStore, *, allow_loopback_http: bool = False):
        self.store = store
        self.allow_loopback_http = allow_loopback_http

    def run_json_feed(self, policy: SourcePolicy) -> dict[str, Any]:
        started = utc_now()
        policy.validate(allow_loopback_http=self.allow_loopback_http)
        self.store.register_source(policy)
        if not policy.enabled:
            self.store.update_source_state(policy.source_id, status="DISABLED", error="Source is disabled.")
            self.store.record_run(policy.source_id, started_at=started, status="DISABLED", error_code="SOURCE_DISABLED")
            return {"sourceId": policy.source_id, "status": "DISABLED", "inserted": 0, "updated": 0, "rejected": 0}

        previous = self.store.source_state(policy.source_id)
        if previous and not bool(previous["enabled"]):
            self.store.record_run(policy.source_id, started_at=started, status="DISABLED", error_code="SOURCE_DISABLED")
            return {"sourceId": policy.source_id, "status": "DISABLED", "inserted": 0, "updated": 0, "rejected": 0}
        now = datetime.now(timezone.utc)
        if previous and previous["next_allowed_at"]:
            try:
                next_allowed = datetime.fromisoformat(previous["next_allowed_at"])
                if next_allowed > now:
                    self.store.record_run(policy.source_id, started_at=started, status="QUOTA_EXCEEDED", error_code="SOURCE_COOLDOWN")
                    return {"sourceId": policy.source_id, "status": "QUOTA_EXCEEDED", "inserted": 0, "updated": 0, "rejected": 0}
            except ValueError:
                pass
        if previous and int(previous["requests_used"]) >= policy.max_requests_per_run:
            # Each CLI invocation is one run; reset the local budget for the next allowed interval.
            self.store.connection.execute("UPDATE job_sources SET requests_used=0 WHERE id=?", (policy.source_id,))
            self.store.connection.commit()

        headers = {"accept": "application/json", "user-agent": "JobPilot-Collector/0.1 (+source-policy; contact configured by source owner)"}
        if previous and previous["etag"]:
            headers["if-none-match"] = previous["etag"]
        if previous and previous["last_modified"]:
            headers["if-modified-since"] = previous["last_modified"]

        try:
            response = self._get(policy, headers, policy.feed_url)
            if response.status_code in (401, 403):
                self.store.connection.execute("UPDATE job_sources SET enabled=0 WHERE id=?", (policy.source_id,))
                self.store.update_source_state(policy.source_id, status="BLOCKED", error=f"Source denied collection (HTTP {response.status_code}).", http_status=response.status_code)
                self.store.record_run(policy.source_id, started_at=started, status="BLOCKED", http_status=response.status_code, error_code="SOURCE_BLOCKED")
                return {"sourceId": policy.source_id, "status": "BLOCKED", "inserted": 0, "updated": 0, "rejected": 0}
            if response.status_code == 429:
                retry_at = self._retry_at(response.headers.get("retry-after"), policy.min_interval_seconds)
                self.store.update_source_state(policy.source_id, status="RATE_LIMITED", error="Source rate limited collection.", next_allowed_at=retry_at, http_status=429)
                self.store.record_run(policy.source_id, started_at=started, status="RATE_LIMITED", http_status=429, error_code="SOURCE_RATE_LIMITED")
                return {"sourceId": policy.source_id, "status": "RATE_LIMITED", "inserted": 0, "updated": 0, "rejected": 0, "nextAllowedAt": retry_at}
            if response.status_code == 304:
                self.store.update_source_state(policy.source_id, status="NOT_MODIFIED", fetched_at=utc_now(), error=None, http_status=304)
                self.store.record_run(policy.source_id, started_at=started, status="NOT_MODIFIED", http_status=304)
                return {"sourceId": policy.source_id, "status": "NOT_MODIFIED", "inserted": 0, "updated": 0, "rejected": 0}
            response.raise_for_status()
            if len(response.content) > policy.max_response_bytes:
                raise CollectionError("RESPONSE_TOO_LARGE", "Source response exceeded the configured size limit.")
            payload = self._payload(policy, response)
            raw_jobs = self._canonical(policy, payload)
            # Paginated aggregators: further pages within this run's request budget, same host, same limits.
            page = 0
            while page + 1 < policy.max_requests_per_run and has_more_pages(policy.provider, payload, page, len(raw_jobs)):
                page += 1
                if policy.min_interval_seconds:
                    time.sleep(1.0)  # Be gentle between pages of one source.
                next_response = self._get(policy, {"accept": headers["accept"], "user-agent": headers["user-agent"]},
                                          provider_feed_url(policy.provider, None, page=page))
                if next_response.status_code == 429:
                    break  # Keep what we have; the next run continues after the cooldown.
                next_response.raise_for_status()
                payload = self._payload(policy, next_response)
                raw_jobs.extend(self._canonical(policy, payload))

            jobs = []
            rejected = 0
            for raw in raw_jobs:
                try:
                    jobs.append(normalize_job(raw, allowed_hosts=policy.allowed_hosts, allow_loopback_http=self.allow_loopback_http))
                except CollectionError:
                    rejected += 1
            inserted, updated = self.store.save_jobs(policy.source_id, jobs, dedupe_rank=0 if policy.provider in {"greenhouse", "lever", "ashby"} else 1)
            fetched_at = utc_now()
            self.store.expire_stale_jobs(policy.source_id, policy.retention_days)
            self.store.update_source_state(policy.source_id, status="SUCCESS", fetched_at=fetched_at,
                etag=response.headers.get("etag"), last_modified=response.headers.get("last-modified"),
                next_allowed_at=(datetime.now(timezone.utc) + timedelta(seconds=policy.min_interval_seconds)).isoformat(timespec="seconds"),
                error=None, http_status=response.status_code)
            self.store.record_run(policy.source_id, started_at=started, status="SUCCESS", http_status=response.status_code,
                records_seen=len(raw_jobs), inserted=inserted, updated=updated, rejected=rejected)
            return {"sourceId": policy.source_id, "status": "SUCCESS", "seen": len(raw_jobs), "inserted": inserted, "updated": updated, "rejected": rejected}
        except httpx.HTTPStatusError as exc:
            code = "SOURCE_HTTP_ERROR"
            status = "FAILED"
            self.store.update_source_state(policy.source_id, status=status, error=code, http_status=exc.response.status_code)
            self.store.record_run(policy.source_id, started_at=started, status=status, http_status=exc.response.status_code, error_code=code)
            raise CollectionError(code, f"Source returned HTTP {exc.response.status_code}.") from exc
        except (httpx.RequestError, json.JSONDecodeError, ValueError) as exc:
            code = "SOURCE_FETCH_FAILED" if isinstance(exc, httpx.RequestError) else "FEED_INVALID"
            self.store.update_source_state(policy.source_id, status="FAILED", error=code)
            self.store.record_run(policy.source_id, started_at=started, status="FAILED", error_code=code)
            raise CollectionError(code, "Source could not be fetched or parsed.") from exc
        except CollectionError as exc:
            self.store.update_source_state(policy.source_id, status="FAILED", error=exc.code)
            self.store.record_run(policy.source_id, started_at=started, status="FAILED", error_code=exc.code)
            raise

    @staticmethod
    def _payload(policy, response):
        """JSON for most providers, XML for Personio (providers.parse_payload). A malformed body is FEED_INVALID."""
        try:
            return parse_payload(policy.provider, response.content)
        except ValueError as exc:  # json.JSONDecodeError and ProviderPayloadError are both ValueErrors
            raise CollectionError("FEED_INVALID", "Response does not match the provider's documented format.") from exc

    @staticmethod
    def _canonical(policy: SourcePolicy, payload: Any) -> list[Any]:
        try:
            records = to_canonical(policy.provider, payload, company=policy.company, board=policy.board)
        except ProviderPayloadError as exc:
            raise CollectionError("FEED_INVALID", "Response does not match the provider's documented format.") from exc
        if len(records) > policy.max_records_per_response:
            raise CollectionError("FEED_RECORD_LIMIT", "Feed exceeded the configured record limit.")
        return records

    @staticmethod
    def _get(policy: SourcePolicy, headers: dict[str, str], url: str) -> httpx.Response:
        # Redirects are disabled to prevent an allowlisted feed redirecting to an unapproved host.
        with httpx.Client(timeout=policy.timeout_seconds, follow_redirects=False) as client:
            for attempt in range(2):
                try:
                    # Every page URL must pass the same host allowlist as the configured feed.
                    SourcePolicy.validate_url_host(url, policy.allowed_hosts)
                    with client.stream("GET", url, headers=headers) as streamed:
                        chunks: list[bytes] = []
                        total = 0
                        for chunk in streamed.iter_bytes():
                            total += len(chunk)
                            if total > policy.max_response_bytes:
                                raise CollectionError("RESPONSE_TOO_LARGE", "Source response exceeded the configured size limit.")
                            chunks.append(chunk)
                        # iter_bytes() already decompressed the body (and the size limit applies to the decompressed
                        # bytes, so a small gzip bomb cannot slip past it). Drop the encoding headers so httpx does not
                        # try to decompress it a second time: real job APIs gzip their responses.
                        plain_headers = [(name, value) for name, value in streamed.headers.multi_items()
                                         if name.lower() not in ("content-encoding", "content-length", "transfer-encoding")]
                        response = httpx.Response(
                            status_code=streamed.status_code,
                            headers=plain_headers,
                            content=b"".join(chunks),
                            request=streamed.request,
                        )
                    if response.status_code >= 500 and attempt == 0:
                        time.sleep(0.1)
                        continue
                    return response
                except httpx.RequestError:
                    if attempt == 0:
                        time.sleep(0.1)
                        continue
                    raise
        raise CollectionError("SOURCE_FETCH_FAILED", "Source request exhausted its bounded retry budget.")

    @staticmethod
    def _retry_at(value: str | None, minimum_seconds: int) -> str:
        delay = float(minimum_seconds)
        if value:
            try:
                delay = max(delay, float(value))
            except ValueError:
                try:
                    parsed = parsedate_to_datetime(value)
                    delay = max(delay, (parsed - datetime.now(timezone.utc)).total_seconds())
                except (TypeError, ValueError, OverflowError):
                    pass
        delay = min(max(delay, 1), 24 * 60 * 60)
        return (datetime.now(timezone.utc) + timedelta(seconds=delay)).isoformat(timespec="seconds")
