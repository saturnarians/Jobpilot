"""Reads one job from a web page's HTML, or from what the Chrome extension saw (docs/features/job-preparation).

schema.org JobPosting data comes first, then the page's own title and description. No network: TypeScript downloads the
page with its address checks (packages/extraction/src/public-job-fetch.ts) and hands the text over.
"""
import html
import json
import re
from urllib.parse import urlsplit

JOB_LIST_TITLE = re.compile(r"^(?:(?:all |current |open |our )?(?:jobs|careers|vacancies|openings|roles|positions))(?: at | - | \| |$)"
                            r"|^(?:\S+ ){1,2}(?:jobs|careers|vacancies)$", re.I)
JOB_PATH = re.compile(r"/(?:jobs?|careers?|vacanc(?:y|ies)|positions?|openings?|roles?)/[^/]+", re.I)
JOB_SIGNS = [re.compile(pattern, re.I) for pattern in (
    r"\bapply (?:now|for this|today|here|online)\b|\bsubmit (?:your |an )?(?:application|resume|cv)\b|\bjob application\b",
    r"\bresponsibilities\b|\bwhat you(?:['’]ll| will) (?:do|be doing)\b|\babout (?:the|this) (?:role|job|position)\b|\bjob description\b",
    r"\bqualifications\b|\bwho you are\b|\bwhat you(?:['’]ll)? (?:need|bring)\b|\byears?['’]? (?:of )?(?:\w+ ){0,2}experience\b|\bwhat we['’]re looking for\b",
    r"\bfull[- ]time\b|\bpart[- ]time\b|\bfixed[- ]term\b|\binternship\b|\bsalary\b|\bbase pay\b",
    r"\bwe(?:['’]re| are) (?:hiring|looking for)\b|\bequal opportunity\b|\bhiring manager\b",
)]
REQUIREMENT_HEADING = re.compile(r"requirement|qualification|what you(?:'ll| will)? need|must[- ]have|who you are|skills", re.I)
MIN_READABLE = 400  # below this there is nothing to judge: the page is empty or fills itself in with scripts


def html_text(value) -> str | None:
    if not isinstance(value, str):
        return None
    value = re.sub(r"<(script|style)\b[^>]*>.*?</\1\s*>", " ", value, flags=re.I | re.S)
    return " ".join(html.unescape(re.sub(r"<[^>]+>", " ", value)).split())[:20_000] or None


def _markup(value) -> str:
    """Some sites escape the description's HTML once or twice ("&lt;p&gt;"); gives it back as HTML."""
    value = value if isinstance(value, str) else ""
    for _ in range(3):
        if re.search(r"</?[a-z]", value, re.I):
            break
        value = html.unescape(value)
    return value


def text(value) -> str | None:
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        return None
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    return " ".join(str(value).split())[:500] or None


def meta_content(page: str, name: str) -> str | None:
    for tag in re.findall(r"<meta\b[^>]*>", page, re.I):
        key = _attribute(tag, "property")
        if (key if key is not None else _attribute(tag, "name") or "").lower() == name:
            return html_text(_attribute(tag, "content"))
    return None


def _attribute(tag: str, name: str) -> str | None:
    match = re.search(rf"\b{name}\s*=\s*(?:\"([^\"]*)\"|'([^']*)'|([^\s>]+))", tag, re.I)
    return next((group for group in match.groups() if group is not None), "") if match else None


def find_posting(blocks: list[str]) -> dict | None:
    """The first JobPosting in the page's JSON-LD blocks, with its employer resolved."""
    for block in blocks:
        try:
            root = json.loads(block.removeprefix("\ufeff").strip())
            posting = _posting_node(root)
        except (ValueError, RecursionError):  # malformed third-party JSON-LD is ignored
            continue
        if posting is None:
            continue
        # Yoast-style @graph pages reference the employer by @id instead of embedding it.
        employer = posting.get("hiringOrganization")
        if isinstance(employer, dict) and not employer.get("name") and isinstance(employer.get("@id"), str):
            graph = root if isinstance(root, list) else root.get("@graph")
            for node in graph if isinstance(graph, list) else []:
                if isinstance(node, dict) and node.get("@id") == employer["@id"]:
                    return {**posting, "hiringOrganization": node}
        return posting
    return None


def _posting_node(value) -> dict | None:
    if isinstance(value, list):
        return next((found for item in value if (found := _posting_node(item)) is not None), None)
    if not isinstance(value, dict):
        return None
    types = value.get("@type")
    if any(isinstance(kind, str) and kind.lower() == "jobposting" for kind in (types if isinstance(types, list) else [types])):
        return value
    return _posting_node(value.get("@graph"))


def _location(value) -> str | None:
    first = (value[0] if value else None) if isinstance(value, list) else value
    if not isinstance(first, dict):
        return text(first)
    address = first.get("address")
    if isinstance(address, str):
        return text(address)
    if not isinstance(address, dict):
        return text(first.get("name"))
    parts = [text(address.get(key)) for key in ("addressLocality", "addressRegion", "addressCountry")]
    return ", ".join(filter(None, parts)) or text(first.get("name"))


def _remote_location(posting: dict) -> str | None:
    if posting.get("jobLocationType") != "TELECOMMUTE":
        return None
    where = _location(posting.get("applicantLocationRequirements"))
    return f"Remote ({where})" if where else "Remote"


def _requirements(posting: dict) -> list[str]:
    """shortcut: only <ul> lists after a requirement-like heading are read; add an AI extractor if coverage is poor."""
    items = []
    description = _markup(posting.get("description"))
    previous_end = 0
    for block in re.finditer(r"<ul\b[^>]*>(.*?)</ul\s*>", description, re.I | re.S):
        lead = html_text(description[previous_end:block.start()]) or ""
        previous_end = block.end()
        if REQUIREMENT_HEADING.search(lead[-120:]):
            items += [value[:300] for item in re.findall(r"<li\b[^>]*>(.*?)</li\s*>", block[1], re.I | re.S) if (value := html_text(item))]
    if isinstance(posting.get("skills"), str):
        items += [skill.strip() for skill in re.split(r"[,;]\s*", posting["skills"]) if skill.strip()]
    education = posting.get("educationRequirements")
    if isinstance(education, dict):
        education = text(education.get("credentialCategory")) or text(education.get("name")) or str(education.get("@id") or "").split("/")[-1]
    if education := text(education):
        items.append(f"Education: {education}")
    experience = posting.get("experienceRequirements")
    months = text(experience.get("monthsOfExperience")) if isinstance(experience, dict) else None
    if months and re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", months) and float(months) > 0:
        items.append(f"At least {months} months of relevant experience")
    return list(dict.fromkeys(items))[:20]


def _job(posting: dict | None, title: str | None, description: str | None, company: str | None) -> dict:
    """The job's fields from its JobPosting; `title`, `description` and `company` are the page's own, used when it has none."""
    data = posting or {}
    employer = data.get("hiringOrganization")
    kinds = data.get("employmentType")
    return {
        "method": "HTML_METADATA" if posting is None else "JSON_LD",
        "job": {
            "title": text(data.get("title")) or title,
            "company": (text(employer.get("name")) if isinstance(employer, dict) else None) or company,
            "location": _location(data.get("jobLocation")) or _remote_location(data),
            "description": html_text(_markup(data.get("description"))) or description,
            "employmentType": (", ".join(filter(None, map(text, kinds))) or None) if isinstance(kinds, list) else text(kinds),
            "datePosted": text(data.get("datePosted")),
            "requirements": _requirements(data),
        },
    }


def read_page(page: str, url: str) -> dict:
    """{method, job}, and for a page without JobPosting data also {kind, pageText}: does it look like one job?"""
    blocks = re.findall(r"<script\b[^>]*type\s*=\s*[\"']application/ld\+json[\"'][^>]*>(.*?)</script\s*>", page, re.I | re.S)
    title_tag = re.search(r"<title\b[^>]*>(.*?)</title\s*>", page, re.I | re.S)
    result = _job(find_posting(blocks), meta_content(page, "og:title") or (html_text(title_tag[1]) if title_tag else None),
                  meta_content(page, "description") or meta_content(page, "og:description"), None)
    if result["method"] == "HTML_METADATA":
        title = result["job"]["title"]
        body = html_text(re.sub(r"<head\b.*?</head\s*>", " ", page, count=1, flags=re.I | re.S))
        result["pageText"] = f"{title or ''} {meta_content(page, 'description') or ''} {body or ''}"
        result["kind"] = page_kind(title, result["pageText"], url)
    return result


def page_kind(title: str | None, body: str, url: str) -> str:
    """JOB, JOB_LIST, OTHER or UNREADABLE. A job needs two signs.

    shortcut: English phrases only. With an AI model configured, its opinion covers other languages (page-kind.ts).
    """
    job_path = bool(JOB_PATH.search(urlsplit(url).path))
    # A job link whose page only names the careers site is a job that loads later, not a list.
    if title and JOB_LIST_TITLE.search(title):
        return "UNREADABLE" if job_path else "JOB_LIST"
    if sum(1 for sign in JOB_SIGNS if sign.search(body)) + job_path >= 2:
        return "JOB"
    if len(body) < MIN_READABLE:
        return "JOB" if job_path else "UNREADABLE"
    return "OTHER"


def read_snapshot(snapshot: dict) -> dict:
    """The same reading for the bounded page snapshot the user sent from the Chrome extension."""
    return _job(find_posting(snapshot["structuredData"]), text(snapshot["title"]),
                html_text(snapshot["description"]) or html_text(snapshot["visibleText"]), text(snapshot["siteName"]))
