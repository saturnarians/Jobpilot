"""Collect from every source in the registry (docs/features/job-sources.md).

    python -m jobpilot_collector.collect_all                      # one pass over every due source
    python -m jobpilot_collector.collect_all --loop 900           # keep running; a pass every 15 minutes
    python -m jobpilot_collector.collect_all --only greenhouse-stripe,himalayas
    python -m jobpilot_collector.collect_all --verify --report report.json   # live check, writes nothing

Each source keeps its own cooldown (provider policy in the registry), so a pass only fetches sources that are
due. Requests to the same host are spaced out. One failing source never stops the others.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx

from .models import CollectionError, SourcePolicy, normalize_job
from .providers import ProviderPayloadError, allowed_hosts, feed_url, has_more_pages, parse_payload, to_canonical
from .runner import Collector
from .store import JobStore
from .db import database_url
from .monitoring import ping_heartbeat, read_heartbeat_url

DEFAULT_REGISTRY = Path(__file__).resolve().parents[1] / "sources" / "registry.json"
HOST_SPACING_SECONDS = 1.0


@dataclass(frozen=True)
class RegistrySource:
    policy: SourcePolicy
    board: str | None
    region: str | None
    # The company's Wikidata item, checked by hand (companies.py).
    wikidata: str | None = None


def load_registry(path: Path = DEFAULT_REGISTRY) -> list[RegistrySource]:
    """Builds and validates one SourcePolicy per registry entry; any invalid entry fails the whole load."""
    document = json.loads(path.read_text(encoding="utf-8"))
    providers: dict[str, dict[str, Any]] = document["providers"]
    seen: set[str] = set()
    sources: list[RegistrySource] = []
    for entry in document["sources"]:
        source = build_source(providers, entry["provider"], entry.get("board"), entry.get("region"),
                              company=entry.get("company"), source_id=entry.get("id"), enabled=bool(entry.get("enabled", True)),
                              wikidata=entry.get("wikidata"))
        if source.policy.source_id in seen:
            raise ValueError(f"Duplicate source id {source.policy.source_id} in {path}.")
        seen.add(source.policy.source_id)
        sources.append(source)
    return sources


def load_providers(path: Path = DEFAULT_REGISTRY) -> dict[str, dict[str, Any]]:
    """Each provider's terms and limits, as recorded in the registry."""
    return json.loads(path.read_text(encoding="utf-8"))["providers"]


def build_source(providers: dict[str, dict[str, Any]], provider: str, board: str | None, region: str | None, *,
                 company: str | None = None, source_id: str | None = None, enabled: bool = True,
                 wikidata: str | None = None) -> RegistrySource:
    """One validated source. Registry entries and suggested boards (suggestions.py) are built the same way, so a
    suggested board gets exactly the provider's terms, host allowlist and limits."""
    if wikidata is not None and not re.fullmatch(r"Q[1-9]\d*", wikidata):
        raise ValueError(f"{wikidata!r} is not a Wikidata item id.")
    rules = providers[provider]
    source_id = source_id or (f"{provider}-{board}" if board else provider)
    url = feed_url(provider, board)
    hosts = allowed_hosts(provider, board)
    if provider == "lever" and region == "eu":  # Lever's EU instance serves the same API on another host.
        url = url.replace("https://api.lever.co/", "https://api.eu.lever.co/")
        hosts = ("api.eu.lever.co",)
    policy = SourcePolicy(
        source_id=source_id,
        name=company or rules["name"],
        feed_url=url,
        permission_basis=rules["permission_basis"],
        attribution=rules["attribution"].format(company=company or rules["name"]),
        allowed_hosts=hosts,
        terms_url=rules["terms_url"],
        terms_reviewed_at=rules["terms_reviewed_at"],
        enabled=enabled and bool(rules.get("enabled", True)),
        max_requests_per_run=int(rules.get("max_requests_per_run", 1)),
        min_interval_seconds=int(rules["min_interval_seconds"]),
        max_response_bytes=int(rules.get("max_response_bytes", 2_000_000)),
        max_records_per_response=int(rules.get("max_records_per_response", 500)),
        retention_days=int(rules.get("retention_days", 30)),
        provider=provider,
        company=company,
        board=board,
    )
    policy.validate()
    return RegistrySource(policy=policy, board=board, region=region, wikidata=wikidata)


def is_due(store: JobStore, policy: SourcePolicy, now: datetime) -> bool:
    state = store.source_state(policy.source_id)
    if state is None:
        return True
    if not bool(state["enabled"]):
        return False  # Blocked (HTTP 401/403) or switched off by an operator.
    if state["next_allowed_at"]:
        try:
            return datetime.fromisoformat(state["next_allowed_at"]) <= now
        except ValueError:
            return True
    return True


def collect_pass(store: JobStore, sources: list[RegistrySource], *, log=print) -> dict[str, int]:
    collector = Collector(store)
    last_request_at: dict[str, float] = {}
    totals = {"fetched": 0, "skipped": 0, "failed": 0, "inserted": 0, "updated": 0}
    for source in sources:
        policy = source.policy
        if not policy.enabled or not is_due(store, policy, datetime.now(timezone.utc)):
            totals["skipped"] += 1
            continue
        host = policy.allowed_hosts[0]
        wait = HOST_SPACING_SECONDS - (time.monotonic() - last_request_at.get(host, 0.0))
        if wait > 0:
            time.sleep(wait)
        try:
            result = collector.run_json_feed(policy)
            totals["fetched"] += 1
            totals["inserted"] += int(result.get("inserted", 0))
            totals["updated"] += int(result.get("updated", 0))
            log(json.dumps({"source": policy.source_id, **{k: v for k, v in result.items() if k != "sourceId"}}))
        except CollectionError as exc:
            totals["failed"] += 1
            log(json.dumps({"source": policy.source_id, "status": "FAILED", "error": exc.code}))
        finally:
            last_request_at[host] = time.monotonic()
    return totals


def verify(sources: list[RegistrySource], *, log=print) -> list[dict[str, Any]]:
    """Fetches each source once (first page only), parses and validates it, and stores nothing."""
    results: list[dict[str, Any]] = []
    last_request_at: dict[str, float] = {}
    with httpx.Client(timeout=20.0, follow_redirects=False, headers={"accept": "application/json",
            "user-agent": "JobPilot-Collector/0.1 (source verification)"}) as client:
        for source in sources:
            policy = source.policy
            host = policy.allowed_hosts[0]
            wait = HOST_SPACING_SECONDS / 2 - (time.monotonic() - last_request_at.get(host, 0.0))
            if wait > 0:
                time.sleep(wait)
            outcome: dict[str, Any] = {"source": policy.source_id, "provider": policy.provider, "company": policy.company}
            try:
                response = client.get(policy.feed_url)
                outcome["http"] = response.status_code
                if response.status_code == 404:
                    outcome["status"] = "NOT_FOUND"
                elif response.status_code >= 300:
                    outcome["status"] = "HTTP_ERROR"
                else:
                    payload = parse_payload(policy.provider, response.content)
                    records = to_canonical(policy.provider, payload, company=policy.company, board=policy.board)
                    valid = 0
                    errors: dict[str, int] = {}
                    for record in records:
                        try:
                            normalize_job(record, allowed_hosts=policy.allowed_hosts)
                            valid += 1
                        except CollectionError as exc:
                            errors[str(exc)] = errors.get(str(exc), 0) + 1
                    outcome.update(status="OK" if valid else "EMPTY", records=len(records), valid=valid,
                                   bytes=len(response.content), more_pages=has_more_pages(policy.provider, payload, 0, len(records)),
                                   over_record_limit=len(records) > policy.max_records_per_response,
                                   over_size_limit=len(response.content) > policy.max_response_bytes)
                    if errors:
                        outcome["rejections"] = errors
            except (httpx.HTTPError, ValueError, ProviderPayloadError) as exc:
                outcome.update(status="ERROR", error=type(exc).__name__)
            finally:
                last_request_at[host] = time.monotonic()
            results.append(outcome)
            log(json.dumps(outcome))
    return results


def discover(names: list[str], *, log=print) -> list[dict[str, Any]]:
    """For each candidate company slug, finds which public board (Greenhouse, Lever US/EU, Ashby, SmartRecruiters) answers.

    Uses only the providers' public read endpoints, at the verification pace. A hit is a board that exists;
    `jobs` says how many postings it has right now.
    """
    found: list[dict[str, Any]] = []
    last_request_at: dict[str, float] = {}
    # SmartRecruiters last: its identifiers are case-sensitive, so a lower-case guess rarely matches there.
    attempts = (("greenhouse", None), ("lever", None), ("lever", "eu"), ("ashby", None), ("smartrecruiters", None))
    with httpx.Client(timeout=20.0, follow_redirects=False, headers={"accept": "application/json",
            "user-agent": "JobPilot-Collector/0.1 (source discovery)"}) as client:
        for raw in names:
            slug = raw.strip()
            if not slug or slug.startswith("#"):
                continue
            for provider, region in attempts:
                try:
                    url = feed_url(provider, slug)
                except ValueError:
                    continue
                if region == "eu":
                    url = url.replace("https://api.lever.co/", "https://api.eu.lever.co/")
                host = url.split("/")[2]
                wait = HOST_SPACING_SECONDS / 2 - (time.monotonic() - last_request_at.get(host, 0.0))
                if wait > 0:
                    time.sleep(wait)
                try:
                    response = client.get(url)
                    if response.status_code != 200:
                        continue
                    records = to_canonical(provider, parse_payload(provider, response.content), company=slug, board=slug)
                except (httpx.HTTPError, ValueError, ProviderPayloadError):
                    continue
                finally:
                    last_request_at[host] = time.monotonic()
                hit = {"slug": slug, "provider": provider, "region": region, "jobs": len(records)}
                found.append(hit)
                log(json.dumps(hit))
                break
    return found


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--registry", type=Path, default=DEFAULT_REGISTRY)
    parser.add_argument("--only", help="Comma-separated source ids.")
    parser.add_argument("--loop", type=int, metavar="SECONDS", help="Repeat a pass every SECONDS (at least 60).")
    parser.add_argument("--verify", action="store_true", help="Live check every source; writes nothing to the database.")
    parser.add_argument("--report", type=Path, help="With --verify or --discover: write the results as JSON here.")
    parser.add_argument("--discover", type=Path, metavar="FILE", help="Find which public board each slug in FILE (one per line) uses.")
    args = parser.parse_args(argv)

    if args.discover:
        found = discover(args.discover.read_text(encoding="utf-8").splitlines())
        if args.report:
            args.report.write_text(json.dumps(found, indent=2), encoding="utf-8")
        print(json.dumps({"found": len(found)}))
        return 0

    sources = load_registry(args.registry)
    if args.only:
        wanted = {item.strip() for item in args.only.split(",") if item.strip()}
        sources = [source for source in sources if source.policy.source_id in wanted]
        missing = wanted - {source.policy.source_id for source in sources}
        if missing:
            print(f"Unknown source ids: {', '.join(sorted(missing))}", file=sys.stderr)
            return 2

    if args.verify:
        results = verify(sources)
        if args.report:
            args.report.write_text(json.dumps(results, indent=2), encoding="utf-8")
        counts: dict[str, int] = {}
        for result in results:
            counts[result["status"]] = counts.get(result["status"], 0) + 1
        print(json.dumps({"summary": counts, "sources": len(results)}))
        return 0

    db_path = os.environ.get("JOBPILOT_DB_PATH", "./.data/jobpilot.sqlite")
    url = database_url()  # PostgreSQL when DATABASE_URL is set (db.py), as for the API
    if not url:
        Path(db_path).expanduser().resolve().parent.mkdir(parents=True, exist_ok=True)
    root = Path(__file__).resolve().parents[3]
    if args.loop is not None and args.loop < 60:
        print("--loop must be at least 60 seconds.", file=sys.stderr)
        return 2
    # Monitoring (docs/operations/monitoring.md): a heartbeat row after every pass, and an outside ping when set.
    heartbeat_url = read_heartbeat_url(os.environ.get("JOBPILOT_HEARTBEAT_URL_COLLECTOR"))
    instance = f"collector:{uuid.uuid4()}"
    started_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    # Boards suggested by pasted links (suggestions.py) join a full pass; `--only` runs exactly what was named.
    from .companies import refresh_companies
    from .suggestions import added_sources, check_suggestions
    providers = load_providers(args.registry)
    registry_ids = {source.policy.source_id for source in load_registry(args.registry)}
    while True:
        store = JobStore(db_path, root / "packages" / "persistence" / "migrations", url=url)
        try:
            suggested: list[RegistrySource] = []
            checked: dict[str, int] = {}
            if not args.only:
                checked = check_suggestions(store, providers, registry_ids)
                suggested = added_sources(store, providers, registry_ids)
            totals = collect_pass(store, sources + suggested)
            totals["suggestedSources"] = len(suggested)
            totals.update(refresh_companies(store, sources))
            store.record_heartbeat(instance, started_at, {"lastPass": totals, "suggestionsChecked": checked, "loopSeconds": args.loop})
        finally:
            store.close()
        ping_heartbeat(heartbeat_url)
        print(json.dumps({"pass": datetime.now(timezone.utc).isoformat(timespec="seconds"), **totals}), flush=True)
        if args.loop is None:
            return 0 if totals["failed"] == 0 else 1
        time.sleep(args.loop)


if __name__ == "__main__":
    raise SystemExit(main())
