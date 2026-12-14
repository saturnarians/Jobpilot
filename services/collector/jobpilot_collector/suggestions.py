"""Boards suggested by pasted job links (docs/features/job-sources.md → "Sources suggested by pasted links").

The API records the board behind a link a user pasted (job_source_suggestions, migration 039). Each collector pass:

1. checks a few suggested boards through the provider's public feed, the same request a normal fetch makes;
2. adds the ones with jobs, built exactly like a registry entry (same terms, host allowlist and limits);
3. collects added boards alongside the registry.

Boards on providers without documented terms (`"auto_add_suggestions": false` in the registry) and sites without a
known board are never fetched until an operator approves them (`pnpm admin sources approve`).
"""
from __future__ import annotations

import json
import re
import sqlite3
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

import httpx

from .collect_all import HOST_SPACING_SECONDS, RegistrySource, build_source
from .models import CollectionError, normalize_job
from .providers import ProviderPayloadError, parse_payload, to_canonical
from .store import JobStore

CHECKS_PER_PASS = 10
MAX_ATTEMPTS = 5
EMPTY_RECHECK = timedelta(days=7)
FAILED_RETRY = timedelta(hours=1)


def display_name(board: str) -> str:
    """'acme-labs' → 'Acme Labs'. The attribution link always opens the real posting, so a rough name never misleads."""
    words = [word for word in re.split(r"[-_.\s]+", board) if word]
    return " ".join(word if any(c.isupper() for c in word) else word.capitalize() for word in words) or board


def _iso(moment: datetime) -> str:
    return moment.isoformat(timespec="seconds")


def _table_exists(store: JobStore) -> bool:
    row = store.connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='job_source_suggestions'").fetchone()
    return row is not None


def check_suggestions(store: JobStore, providers: dict[str, dict[str, Any]], registry_ids: set[str], *,
                      get: Callable[[str], httpx.Response] | None = None, now: datetime | None = None,
                      limit: int = CHECKS_PER_PASS, log=print) -> dict[str, int]:
    """Checks up to `limit` due suggestions. Returns how many ended in each status."""
    if not _table_exists(store):
        return {}  # The API has not applied migration 039 yet; nothing to check.
    now = now or datetime.now(timezone.utc)
    listed = {source_id.lower() for source_id in registry_ids}
    rows = store.connection.execute(
        """SELECT key, provider, board, region, status, attempts FROM job_source_suggestions
        WHERE provider IS NOT NULL AND next_check_at IS NOT NULL AND next_check_at <= ?
          AND status IN ('PENDING_CHECK', 'APPROVED', 'EMPTY', 'FAILED')
        ORDER BY times_suggested DESC, first_suggested_at LIMIT ?""", (_iso(now), limit)).fetchall()
    counts: dict[str, int] = {}
    client: httpx.Client | None = None
    last_request_at: dict[str, float] = {}
    try:
        for row in rows:
            provider, board, region = row["provider"], row["board"], row["region"]
            source_id = f"{provider}-{board}"
            rules = providers.get(provider)
            update: dict[str, Any]
            if source_id.lower() in listed:
                update = {"status": "ALREADY_LISTED", "next_check_at": None}
            elif rules is None or not rules.get("enabled", True):
                update = {"status": "NEEDS_REVIEW", "next_check_at": None, "note": "This provider is switched off in the registry."}
            elif row["status"] == "PENDING_CHECK" and not rules.get("auto_add_suggestions", True):
                update = {"status": "NEEDS_REVIEW", "next_check_at": None,
                          "note": "This provider publishes no terms for reuse; an operator decides."}
            else:
                try:
                    source = build_source(providers, provider, board, region, company=display_name(board))
                except (ValueError, CollectionError):
                    update = {"status": "NOT_FOUND", "next_check_at": None, "note": "Not a valid board name for this provider."}
                else:
                    if get is None and client is None:
                        client = httpx.Client(timeout=20.0, follow_redirects=False, headers={
                            "accept": "application/json", "user-agent": "JobPilot-Collector/0.1 (suggested source check)"})
                    fetch = get or client.get  # type: ignore[union-attr]
                    host = source.policy.allowed_hosts[0]
                    wait = HOST_SPACING_SECONDS - (time.monotonic() - last_request_at.get(host, 0.0))
                    if get is None and wait > 0:
                        time.sleep(wait)
                    try:
                        update = _probe(fetch, source, row["attempts"], now)
                    finally:
                        last_request_at[host] = time.monotonic()
                    if update["status"] == "ADDED":
                        update["source_id"] = source.policy.source_id
            _save(store, row["key"], update, now)
            counts[update["status"]] = counts.get(update["status"], 0) + 1
            log_entry = {"suggestion": row["key"], "status": update["status"]}
            if update.get("jobs_found") is not None:
                log_entry["jobs"] = update["jobs_found"]
            log(json.dumps(log_entry))
    finally:
        if client is not None:
            client.close()
    return counts


def _probe(fetch: Callable[[str], httpx.Response], source: RegistrySource, attempts: int, now: datetime) -> dict[str, Any]:
    """One request to the board's public feed; parsed and validated exactly as a normal fetch would be."""
    policy = source.policy
    try:
        response = fetch(policy.feed_url)
        if response.status_code == 404:
            return {"status": "NOT_FOUND", "next_check_at": None, "attempts": attempts + 1}
        if response.status_code != 200 or len(response.content) > policy.max_response_bytes:
            raise ValueError(f"HTTP {response.status_code}")
        records = to_canonical(policy.provider, parse_payload(policy.provider, response.content), company=policy.company, board=policy.board)
        valid = 0
        for record in records[: policy.max_records_per_response]:
            try:
                normalize_job(record, allowed_hosts=policy.allowed_hosts)
                valid += 1
            except CollectionError:
                pass
    except (httpx.HTTPError, ValueError, ProviderPayloadError):
        attempts += 1
        retry = None if attempts >= MAX_ATTEMPTS else _iso(now + FAILED_RETRY * attempts)
        return {"status": "FAILED", "next_check_at": retry, "attempts": attempts}
    if valid == 0:
        return {"status": "EMPTY", "next_check_at": _iso(now + EMPTY_RECHECK), "attempts": 0, "jobs_found": 0}
    return {"status": "ADDED", "next_check_at": None, "attempts": 0, "jobs_found": valid}


def _save(store: JobStore, key: str, update: dict[str, Any], now: datetime) -> None:
    columns = ["status", "next_check_at", "attempts", "jobs_found", "source_id", "note"]
    values = {name: update[name] for name in columns if name in update}
    values["checked_at"] = _iso(now)
    assignments = ", ".join(f"{name}=?" for name in values)
    with store.connection:
        # Only if no operator decided in the meantime (a rejection while the request was in flight wins).
        store.connection.execute(
            f"UPDATE job_source_suggestions SET {assignments} WHERE key=? AND status NOT IN ('REJECTED','NEEDS_REVIEW')",
            (*values.values(), key))


def added_sources(store: JobStore, providers: dict[str, dict[str, Any]], registry_ids: set[str], *, log=print) -> list[RegistrySource]:
    """Suggested boards that passed their check, as sources for this pass. Registry entries always win."""
    if not _table_exists(store):
        return []
    listed = {source_id.lower() for source_id in registry_ids}
    sources: list[RegistrySource] = []
    try:
        rows = store.connection.execute(
            "SELECT key, provider, board, region FROM job_source_suggestions WHERE status='ADDED' ORDER BY first_suggested_at").fetchall()
    except sqlite3.OperationalError:
        return []
    for row in rows:
        if row["provider"] not in providers or f"{row['provider']}-{row['board']}".lower() in listed:
            continue
        try:
            sources.append(build_source(providers, row["provider"], row["board"], row["region"], company=display_name(row["board"])))
        except (ValueError, CollectionError):
            log(json.dumps({"suggestion": row["key"], "status": "SKIPPED", "error": "invalid"}))
    return sources
