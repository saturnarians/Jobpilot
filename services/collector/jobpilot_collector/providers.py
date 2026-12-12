"""Official job APIs → JobPilot's canonical feed record (see models.normalize_job).

Every provider here publishes a documented, keyless, read-only API intended for showing its jobs elsewhere
(docs/features/job-sources.md lists the terms each one sets). The functions are pure: they take the parsed
JSON of one response and return canonical dicts, so they can be tested offline against saved fixtures.

Canonical record: id, title, company, location, work_mode, description, apply_url, source_url, posted_at.
"""
from __future__ import annotations

import html
import re
from datetime import datetime, timezone
from typing import Any, Callable
from urllib.parse import quote

MAX_DESCRIPTION = 30_000

PROVIDERS = ("jobpilot", "greenhouse", "lever", "ashby", "smartrecruiters", "himalayas", "jobicy", "arbeitnow")
COMPANY_BOARDS = {"greenhouse", "lever", "ashby", "smartrecruiters"}


def feed_url(provider: str, board: str | None, *, page: int = 0) -> str:
    """The URL for one page of a source. Company-board providers need `board` (the company's slug)."""
    if provider in COMPANY_BOARDS and not (board and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}", board)):
        raise ValueError(f"{provider} needs a board slug of letters, digits, '.', '_' or '-'.")
    slug = quote(board or "", safe="")
    if provider == "greenhouse":
        return f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs?content=true"
    if provider == "lever":
        return f"https://api.lever.co/v0/postings/{slug}?mode=json"
    if provider == "ashby":
        return f"https://api.ashbyhq.com/posting-api/job-board/{slug}?includeCompensation=true"
    if provider == "smartrecruiters":
        # Posting API (developers.smartrecruiters.com/docs/posting-api): newest 100 postings, the API's page maximum.
        # Company identifiers are case-sensitive (BoschGroup, not boschgroup).
        return f"https://api.smartrecruiters.com/v1/companies/{slug}/postings?limit=100"
    if provider == "himalayas":
        return f"https://himalayas.app/jobs/api?limit=20&offset={page * 20}"
    if provider == "jobicy":
        return "https://jobicy.com/api/v2/remote-jobs?count=100"
    if provider == "arbeitnow":
        return f"https://www.arbeitnow.com/api/job-board-api?page={page + 1}"
    raise ValueError(f"Unknown provider {provider!r}.")


def allowed_hosts(provider: str) -> tuple[str, ...]:
    return {
        "greenhouse": ("boards-api.greenhouse.io",),
        "lever": ("api.lever.co",),
        "ashby": ("api.ashbyhq.com",),
        "smartrecruiters": ("api.smartrecruiters.com",),
        "himalayas": ("himalayas.app",),
        "jobicy": ("jobicy.com",),
        "arbeitnow": ("www.arbeitnow.com",),
    }.get(provider, ())


def has_more_pages(provider: str, payload: Any, page: int, records: int) -> bool:
    """Whether another page exists. Only the paginated aggregators return True."""
    if provider == "himalayas" and isinstance(payload, dict):
        total = _int(payload.get("totalCount"))
        return records > 0 and total is not None and (page + 1) * 20 < total
    if provider == "arbeitnow" and isinstance(payload, dict):
        links = payload.get("links") if isinstance(payload.get("links"), dict) else {}
        return records > 0 and bool(links.get("next"))
    return False


def to_canonical(provider: str, payload: Any, *, company: str | None = None, board: str | None = None) -> list[dict[str, Any]]:
    """All records in one response, converted. `company` names the employer for single-company boards."""
    if provider == "greenhouse":
        return _greenhouse(payload, company, board)
    parser: Callable[[Any, str | None], list[dict[str, Any]]] = {
        "jobpilot": _jobpilot, "greenhouse": _greenhouse, "lever": _lever, "ashby": _ashby, "smartrecruiters": _smartrecruiters,
        "himalayas": _himalayas, "jobicy": _jobicy, "arbeitnow": _arbeitnow,
    }[provider]
    return parser(payload, company)


# ---- Providers -------------------------------------------------------------------------------------------

def _pay(low: Any, high: Any, currency: Any, period: Any) -> dict[str, Any] | None:
    """A provider's structured pay as the canonical {min, max, currency, period}; validated later by pay.structured()."""
    if low in (None, "", 0) and high in (None, "", 0):
        return None
    return {"min": low, "max": high, "currency": currency, "period": period}


def _jobpilot(payload: Any, _company: str | None) -> list[dict[str, Any]]:
    records = payload.get("jobs") if isinstance(payload, dict) else payload
    return records if isinstance(records, list) else _invalid()


def _greenhouse(payload: Any, company: str | None, board: str | None = None) -> list[dict[str, Any]]:
    jobs = _list(payload, "jobs")
    out = []
    for job in jobs:
        location = _location((job.get("location") or {}).get("name") if isinstance(job.get("location"), dict) else None)
        url = _text(job.get("absolute_url"))
        if board and not (url or "").startswith("https://") and _text(job.get("id")):
            # Some employers link to a plain-http careers page; Greenhouse's own job page is always https.
            url = f"https://job-boards.greenhouse.io/{quote(board, safe='')}/jobs/{_text(job.get('id'))}"
        out.append({
            "id": _text(job.get("id")),
            "title": _text(job.get("title")),
            "company": _text(job.get("company_name")) or company,
            "location": location,
            "work_mode": _mode_from_location(location),
            # Greenhouse returns HTML that is itself HTML-escaped (&lt;p&gt;…), hence the double unescape.
            "description": _html_to_text(html.unescape(_text(job.get("content")) or "")),
            "apply_url": url,
            "source_url": url,
            "posted_at": _iso(job.get("first_published") or job.get("updated_at")),
        })
    return out


def _lever(payload: Any, company: str | None) -> list[dict[str, Any]]:
    jobs = payload if isinstance(payload, list) else _invalid()
    out = []
    for job in jobs:
        if not isinstance(job, dict):
            continue
        categories = job.get("categories") if isinstance(job.get("categories"), dict) else {}
        location = _location(categories.get("location"))
        workplace = (_text(job.get("workplaceType")) or "").lower()
        sections = "\n\n".join(
            f"{_text(item.get('text')) or ''}\n{_html_to_text(_text(item.get('content')) or '')}"
            for item in job.get("lists") or [] if isinstance(item, dict))
        description = "\n\n".join(part for part in (_text(job.get("descriptionPlain")), sections, _text(job.get("additionalPlain"))) if part)
        out.append({
            "id": _text(job.get("id")),
            "title": _text(job.get("text")),
            "company": company,
            "location": location,
            "work_mode": {"remote": "REMOTE", "hybrid": "HYBRID", "on-site": "ONSITE", "onsite": "ONSITE"}.get(workplace) or _mode_from_location(location),
            "description": _clip(description),
            "apply_url": _text(job.get("applyUrl")) or _text(job.get("hostedUrl")),
            "source_url": _text(job.get("hostedUrl")),
            "posted_at": _iso(job.get("createdAt")),
            # Lever's structured range: {min, max, currency, interval: "per-year-salary" | "per-hour-wage" | ...}
            "pay": _pay(salary.get("min"), salary.get("max"), salary.get("currency"), salary.get("interval"))
            if isinstance((salary := job.get("salaryRange")), dict) else None,
        })
    return out


def _ashby_pay(job: dict[str, Any], payload: Any) -> dict[str, Any] | None:
    # includeCompensation=true: summaryComponents[] with compensationType, interval ("1 YEAR"), currencyCode, minValue,
    # maxValue. The docs place it on each job but their example shows it beside "jobs", so both are read.
    for holder in (job.get("compensation"), payload.get("compensation") if isinstance(payload, dict) and len(_list(payload, "jobs")) == 1 else None):
        if not isinstance(holder, dict):
            continue
        for component in holder.get("summaryComponents") or []:
            if isinstance(component, dict) and str(component.get("compensationType", "")).lower() == "salary":
                return _pay(component.get("minValue"), component.get("maxValue"), component.get("currencyCode"), component.get("interval"))
    return None


def _ashby(payload: Any, company: str | None) -> list[dict[str, Any]]:
    jobs = _list(payload, "jobs")
    out = []
    for job in jobs:
        if job.get("isListed") is False:
            continue
        location = _location(job.get("location"))
        workplace = (_text(job.get("workplaceType")) or "").lower().replace("-", "").replace(" ", "")
        mode = "REMOTE" if job.get("isRemote") is True or workplace == "remote" else {"hybrid": "HYBRID", "onsite": "ONSITE"}.get(workplace)
        out.append({
            "id": _text(job.get("id")),
            "title": _text(job.get("title")),
            "company": company,
            "location": location,
            "work_mode": mode or _mode_from_location(location),
            "description": _clip(_text(job.get("descriptionPlain")) or _html_to_text(_text(job.get("descriptionHtml")) or "")),
            "apply_url": _text(job.get("applyUrl")) or _text(job.get("jobUrl")),
            "source_url": _text(job.get("jobUrl")),
            "posted_at": _iso(job.get("publishedAt")),
            "pay": _ashby_pay(job, payload),
        })
    return out


def _smartrecruiters(payload: Any, company: str | None) -> list[dict[str, Any]]:
    """Posting API list response: {offset, limit, totalFound, content: [...]}. The list carries no description (that is
    one more request per posting); matching works from the title, function, department and location until a detail
    fetch is added. Postings link to jobs.smartrecruiters.com/<company>/<id>, where JobPilot's adapter opens the form."""
    out = []
    for job in _list(payload, "content"):
        owner = job.get("company") if isinstance(job.get("company"), dict) else {}
        identifier = _text(owner.get("identifier"))
        posting_id = _text(job.get("id"))
        if not identifier or not posting_id or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}", identifier) or not posting_id.isdigit():
            continue
        place = job.get("location") if isinstance(job.get("location"), dict) else {}
        location = _text(place.get("fullLocation")) or ", ".join(
            part for part in (_text(place.get("city")), _text(place.get("region")), (_text(place.get("country")) or "").upper() or None) if part) or None
        mode = "REMOTE" if place.get("remote") is True else "HYBRID" if place.get("hybrid") is True else None
        labels = [_text(item.get("label")) for key in ("function", "department", "typeOfEmployment", "experienceLevel")
                  if isinstance(item := job.get(key), dict)]
        url = f"https://jobs.smartrecruiters.com/{quote(identifier, safe='')}/{posting_id}"
        out.append({
            "id": posting_id,
            "title": _text(job.get("name")),
            "company": _text(owner.get("name")) or company,
            "location": _clip(location),
            "work_mode": mode or _mode_from_location(location),
            "description": _clip(" · ".join(label for label in labels if label)) or None,
            "apply_url": url,
            "source_url": url,
            "posted_at": _iso(job.get("releasedDate")),
            "pay": None,
        })
    return out


def _himalayas(payload: Any, _company: str | None) -> list[dict[str, Any]]:
    jobs = _list(payload, "jobs")
    out = []
    for job in jobs:
        restrictions = job.get("locationRestrictions")
        location = ", ".join(_text(item.get("name") if isinstance(item, dict) else item) or "" for item in restrictions).strip(", ") \
            if isinstance(restrictions, list) and restrictions else "Worldwide"
        # Himalayas' terms: send applicants through the API's applicationLink, never a rewritten employer link.
        link = _text(job.get("applicationLink"))
        page = _text(job.get("guid")) if (_text(job.get("guid")) or "").startswith("https://") else link
        out.append({
            "id": _text(job.get("guid")) or link,
            "title": _text(job.get("title")),
            "company": _text(job.get("companyName")),
            "location": _location(location),
            "work_mode": "REMOTE",  # Himalayas lists remote jobs only.
            "description": _html_to_text(_text(job.get("description")) or _text(job.get("excerpt")) or ""),
            "apply_url": link,
            "source_url": page,
            "posted_at": _iso(job.get("pubDate")),
            # minSalary, maxSalary, currency, salaryPeriod (hourly, weekly, fortnightly, monthly, annual by default)
            "pay": _pay(job.get("minSalary"), job.get("maxSalary"), job.get("currency"), job.get("salaryPeriod") or "annual"),
        })
    return out


def _jobicy(payload: Any, _company: str | None) -> list[dict[str, Any]]:
    jobs = _list(payload, "jobs")
    out = []
    for job in jobs:
        url = _text(job.get("url"))
        out.append({
            "id": _text(job.get("id")) or url,
            "title": html.unescape(_text(job.get("jobTitle")) or ""),
            "company": html.unescape(_text(job.get("companyName")) or ""),
            "location": _location(job.get("jobGeo")) or "Anywhere",
            "work_mode": "REMOTE",  # Jobicy lists remote jobs only.
            "description": _html_to_text(_text(job.get("jobDescription")) or _text(job.get("jobExcerpt")) or ""),
            # Jobicy's terms: credit Jobicy and link to the listing on Jobicy.
            "apply_url": url,
            "source_url": url,
            "posted_at": _iso(job.get("pubDate")),
            # salaryMin/salaryMax/salaryCurrency/salaryPeriod; older responses used annualSalaryMin/annualSalaryMax.
            "pay": _pay(job.get("salaryMin", job.get("annualSalaryMin")), job.get("salaryMax", job.get("annualSalaryMax")),
                        job.get("salaryCurrency"), job.get("salaryPeriod") or ("annual" if job.get("annualSalaryMin") is not None else None)),
        })
    return out


def _arbeitnow(payload: Any, _company: str | None) -> list[dict[str, Any]]:
    jobs = _list(payload, "data")
    out = []
    for job in jobs:
        url = _text(job.get("url"))
        location = _location(job.get("location"))
        out.append({
            "id": _text(job.get("slug")) or url,
            "title": _text(job.get("title")),
            "company": _text(job.get("company_name")),
            "location": location,
            "work_mode": "REMOTE" if job.get("remote") is True else _mode_from_location(location),
            "description": _html_to_text(_text(job.get("description")) or ""),
            # Arbeitnow asks for a link back: both links point at the Arbeitnow listing.
            "apply_url": url,
            "source_url": url,
            "posted_at": _iso(job.get("created_at")),
        })
    return out


# ---- Helpers ---------------------------------------------------------------------------------------------

class ProviderPayloadError(ValueError):
    """The response did not have the documented shape (the caller records FEED_INVALID)."""


def _invalid() -> list[dict[str, Any]]:
    raise ProviderPayloadError("Response does not have the provider's documented shape.")


def _list(payload: Any, key: str) -> list[dict[str, Any]]:
    records = payload.get(key) if isinstance(payload, dict) else None
    if not isinstance(records, list):
        _invalid()
    return [record for record in records if isinstance(record, dict)]


def _text(value: Any) -> str | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return str(int(value)) if float(value).is_integer() else str(value)
    if isinstance(value, str):
        return value.strip() or None
    return None


def _int(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _iso(value: Any) -> str | None:
    """ISO-8601 from ISO strings, 'YYYY-MM-DD HH:MM:SS', or Unix seconds/milliseconds. None if unparseable."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) or (isinstance(value, str) and value.strip().isdigit()):
        number = float(value)
        if number > 10_000_000_000:  # milliseconds
            number /= 1000
        try:
            return datetime.fromtimestamp(number, tz=timezone.utc).isoformat(timespec="seconds")
        except (OverflowError, OSError, ValueError):
            return None
    if isinstance(value, str):
        candidate = value.strip().replace("Z", "+00:00")
        try:
            parsed = datetime.fromisoformat(candidate)
        except ValueError:
            try:
                parsed = datetime.strptime(candidate, "%Y-%m-%d %H:%M:%S")
            except ValueError:
                return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.isoformat(timespec="seconds")
    return None


_BLOCK = re.compile(r"</?(p|div|br|li|ul|ol|h[1-6]|tr|section|article)\b[^>]*>", re.IGNORECASE)
_TAG = re.compile(r"<[^>]+>")
_SCRIPT = re.compile(r"<(script|style)\b.*?</\1\s*>", re.IGNORECASE | re.DOTALL)


def _html_to_text(value: str) -> str | None:
    """Readable plain text: block tags become line breaks, everything else is dropped. Never returns markup."""
    if not value:
        return None
    text = _SCRIPT.sub(" ", value)
    text = _BLOCK.sub("\n", text)
    text = html.unescape(_TAG.sub("", text))
    lines = [re.sub(r"[ \t ]+", " ", line).strip() for line in text.splitlines()]
    return _clip("\n".join(line for line in lines if line))


def _location(value: Any) -> str | None:
    """Locations can list dozens of cities; keep the first 300 characters (the collector's limit), whole words."""
    text = _text(value)
    if not text or len(text) <= 300:
        return text
    return text[:297].rsplit(" ", 1)[0].rstrip(",;/ ") + "…"


def _clip(value: str | None) -> str | None:
    if not value:
        return None
    return value if len(value) <= MAX_DESCRIPTION else value[: MAX_DESCRIPTION - 1].rstrip() + "…"


def _mode_from_location(location: str | None) -> str:
    lowered = (location or "").lower()
    if "remote" in lowered or "anywhere" in lowered:
        return "REMOTE"
    if "hybrid" in lowered:
        return "HYBRID"
    return "ONSITE" if lowered else "UNKNOWN"
