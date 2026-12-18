"""Company logos and sizes for job cards (docs/features/job-sources.md → "Company logos and sizes").

Two sources: the logo a job feed sends with its jobs (Himalayas), and Wikidata for company boards whose registry
entry names the company's Wikidata item. The item ids were checked by hand: matching companies by name gives wrong
companies, and a wrong logo is worse than none.
"""
from __future__ import annotations

import hashlib
import json
import time
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import unquote, urlsplit

import httpx

from .store import JobStore

LOGO_HOSTS = {"cdn-images.himalayas.app", "upload.wikimedia.org", "thumb.wikimedia.org"}
MAX_LOGO_BYTES = 200_000
LOGOS_PER_PASS = 60
FACTS_DAYS = 30
RETRY_DAYS = 7
# An older head count says little about the company today.
MAX_COUNT_AGE_YEARS = 3
# Licences that ask for no credit next to the image.
FREE_LICENCES = {"public domain", "cc0"}
HEADERS = {"user-agent": "JobPilot-Collector/0.1 (company details)"}


def is_logo_url(url: Any) -> bool:
    if not isinstance(url, str) or len(url) > 2048:
        return False
    try:
        parts = urlsplit(url)
        return parts.scheme == "https" and parts.hostname in LOGO_HOSTS and parts.port is None and not parts.username
    except ValueError:
        return False


def image_type(body: bytes) -> str | None:
    """From the bytes, not the header. SVG is left out on purpose: it can carry scripts."""
    if body.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if body.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    return "image/webp" if body[:4] == b"RIFF" and body[8:12] == b"WEBP" else None


def _claims(entity: dict[str, Any], prop: str) -> list[dict[str, Any]]:
    return [claim for claim in entity.get("claims", {}).get(prop, [])
            if claim.get("rank") != "deprecated" and claim.get("mainsnak", {}).get("datavalue")]


def employees(entity: dict[str, Any], this_year: int) -> tuple[int, int] | None:
    """The newest dated head count as (people, year), whichever is marked preferred: that mark is often out of date.
    Undated, old and impossible counts are left out."""
    counts = []
    for claim in _claims(entity, "P1128"):
        try:
            year = int(claim["qualifiers"]["P585"][0]["datavalue"]["value"]["time"][1:5])
            people = float(claim["mainsnak"]["datavalue"]["value"]["amount"])
        except (KeyError, IndexError, TypeError, ValueError):
            continue
        if people.is_integer() and 10 <= people < 10_000_000 and this_year - MAX_COUNT_AGE_YEARS <= year <= this_year:
            counts.append((year, int(people)))
    return (max(counts)[1], max(counts)[0]) if counts else None


def logo_file(entity: dict[str, Any]) -> str | None:
    """The Wikimedia Commons file name of the logo in use now."""
    current = [claim for claim in _claims(entity, "P154") if "P582" not in claim.get("qualifiers", {})]
    current = [claim for claim in current if claim.get("rank") == "preferred"] or current
    return str(current[-1]["mainsnak"]["datavalue"]["value"]).replace("_", " ") if current else None


def refresh_companies(store: JobStore, sources: list[Any], *, log=print) -> dict[str, int]:
    """One pass. Never stops collection: whatever fails is tried again later."""
    totals = {"companies": 0, "logos": 0}
    db = store.connection
    with db:
        db.execute("""DELETE FROM company_details WHERE (source_id, company) NOT IN (SELECT source_id, company FROM jobs WHERE active = 1)
            AND NOT (company = '' AND source_id IN (SELECT source_id FROM jobs WHERE active = 1))""")
    with httpx.Client(timeout=20.0, follow_redirects=False, headers=HEADERS) as client:
        try:
            totals["companies"] = _refresh_facts(store, sources, client)
        except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as exc:
            log(json.dumps({"companies": "FACTS_FAILED", "error": type(exc).__name__}))
        totals["logos"] = _download_logos(store, client, log)
    return totals


def _ask(client: httpx.Client, host: str, **params: str) -> dict[str, Any]:
    response = client.get(f"https://{host}/w/api.php", params={"format": "json", "formatversion": "2", "maxlag": "5", **params})
    response.raise_for_status()
    body = response.json()
    if "error" in body:
        raise ValueError("The API returned an error.")  # e.g. maxlag: the servers are busy
    return body


def _refresh_facts(store: JobStore, sources: list[Any], client: httpx.Client) -> int:
    db = store.connection
    now = datetime.now(timezone.utc)
    stale = (now - timedelta(days=FACTS_DAYS)).isoformat(timespec="seconds")
    active = {row[0] for row in db.execute("SELECT DISTINCT source_id FROM jobs WHERE active = 1")}
    fresh = {row[0] for row in db.execute("SELECT source_id FROM company_details WHERE company = '' AND facts_checked_at > ?", (stale,))}
    due = {source.policy.source_id: source.wikidata for source in sources
           if source.wikidata and source.policy.source_id in active - fresh}
    items = sorted(set(due.values()))
    for start in range(0, len(items), 50):  # both APIs answer for up to 50 at a time
        batch = items[start:start + 50]
        entities = _ask(client, "www.wikidata.org", action="wbgetentities", ids="|".join(batch), props="claims")["entities"]
        files = {item: logo_file(entities.get(item, {})) for item in batch}
        urls = _logo_urls(client, sorted({name for name in files.values() if name}))
        with db:
            for source_id, item in due.items():
                if item not in files:
                    continue
                count = employees(entities.get(item, {}), now.year)
                db.execute("""INSERT INTO company_details (source_id, company, employees, employees_year, facts_checked_at)
                    VALUES (?, '', ?, ?, ?) ON CONFLICT (source_id, company) DO UPDATE SET employees = excluded.employees,
                    employees_year = excluded.employees_year, facts_checked_at = excluded.facts_checked_at""",
                           (source_id, *(count or (None, None)), now.isoformat(timespec="seconds")))
                store.set_logo_url(source_id, "", urls.get(files[item] or ""))
        time.sleep(1.0)
    return len(due)


def _logo_urls(client: httpx.Client, files: list[str]) -> dict[str, str]:
    """A small PNG of each file that is free to use without credit."""
    if not files:
        return {}
    query = _ask(client, "commons.wikimedia.org", action="query", prop="imageinfo", iiprop="url|extmetadata",
                 iiextmetadatafilter="LicenseShortName", iiurlwidth="128", titles="|".join(f"File:{name}" for name in files))["query"]
    found = {}
    for page in query.get("pages", []):
        info = (page.get("imageinfo") or [{}])[0]
        licence = str(info.get("extmetadata", {}).get("LicenseShortName", {}).get("value", "")).lower()
        if licence in FREE_LICENCES and is_logo_url(info.get("thumburl")):
            found[unquote(page["title"]).removeprefix("File:")] = info["thumburl"]
    return found


def _download_logos(store: JobStore, client: httpx.Client, log) -> int:
    db = store.connection
    now = datetime.now(timezone.utc)
    rows = db.execute("""SELECT source_id, company, logo_url FROM company_details WHERE logo_due_at <= ?
        ORDER BY logo_due_at LIMIT ?""", (now.isoformat(timespec="seconds"), LOGOS_PER_PASS)).fetchall()
    saved = 0
    for index, row in enumerate(rows):
        if index:
            time.sleep(1.0)
        body = None
        try:
            body = _image(client, row["logo_url"])
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code == 429:
                log(json.dumps({"companies": "LOGOS_RATE_LIMITED"}))
                break  # the rest stay due for the next pass
        except httpx.HTTPError:
            pass
        kind = image_type(body) if body else None
        with db:
            if body and kind:
                db.execute("""UPDATE company_details SET logo_id = ?, logo_type = ?, logo_image = ?, logo_due_at = NULL
                    WHERE source_id = ? AND company = ?""", (hashlib.sha256(body).hexdigest(), kind, body, row["source_id"], row["company"]))
                saved += 1
            else:
                retry = (now + timedelta(days=RETRY_DAYS)).isoformat(timespec="seconds")
                db.execute("UPDATE company_details SET logo_due_at = ? WHERE source_id = ? AND company = ?", (retry, row["source_id"], row["company"]))
    return saved


def _image(client: httpx.Client, url: str) -> bytes | None:
    if not is_logo_url(url):
        return None
    with client.stream("GET", url) as response:
        response.raise_for_status()
        body = b""
        for chunk in response.iter_bytes():
            body += chunk
            if len(body) > MAX_LOGO_BYTES:
                return None
        return body
