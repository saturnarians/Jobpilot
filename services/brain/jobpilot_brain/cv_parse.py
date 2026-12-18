"""Rules-only CV parser (docs/features/cv-import.md): text lines in, a JSON Resume draft out. No AI, no network.

The approach follows the one OpenResume describes (lines from the PDF layout, then sections found by their headings,
then fields by pattern), written fresh here: OpenResume is AGPL-3.0, so none of its code is used.

Steps: 1) find section headings; 2) the lines above the first heading are the header (name, headline, contacts);
3) each section is split into entries around date ranges and bullet runs; 4) fields are picked by pattern.
Whatever cannot be placed is counted and listed, so the review screen can show what to add by hand.

TypeScript checks the draft again with parseResume() before anyone sees it.
"""
import json
import re
from pathlib import Path
from urllib.parse import urlsplit

# ---------------------------------------------------------------------------------------------------------------------
# Headings

HEADINGS = {
    "summary": [
        "summary", "professional summary", "profile", "professional profile", "about", "about me", "objective",
        "career objective", "personal statement", "overview", "career summary", "executive summary",
        "personal profile",
    ],
    "work": [
        "experience", "work experience", "professional experience", "employment", "employment history",
        "work history", "career history", "relevant experience", "internships", "internship", "internship experience",
        "experience and internships", "professional background", "work",
    ],
    "education": [
        "education", "academic background", "education and training", "academic qualifications",
        "educational background", "academics", "education and certifications", "qualifications",
    ],
    "skills": [
        "skills", "technical skills", "core skills", "key skills", "core competencies", "competencies",
        "technologies", "tech stack", "tools", "skills and tools", "technical proficiencies", "expertise",
        "areas of expertise", "skills and technologies", "technical expertise", "stack",
    ],
    "projects": [
        "projects", "personal projects", "selected projects", "key projects", "side projects", "open source",
        "portfolio", "project experience", "academic projects", "notable projects",
    ],
    "certificates": [
        "certifications", "certificates", "licenses and certifications", "courses and certifications",
        "certifications and courses", "courses", "training", "licenses", "professional certifications",
        "certification",
    ],
    "languages": [
        "languages", "spoken languages", "language skills", "language",
    ],
    "other": [
        "awards", "honors", "honours", "achievements", "awards and honors", "publications", "volunteering",
        "volunteer experience", "interests", "hobbies", "references", "activities", "leadership",
        "extracurricular activities", "extracurriculars", "contact", "contact information", "personal details",
        "personal information", "hobbies and interests", "referees", "memberships", "affiliations",
    ],
}
HEADING_LOOKUP = {name: key for key, names in HEADINGS.items() for name in names}
HEADING_TAILS = {"history", "details", "information", "highlights", "background", "summary", "section", "and tools", "tools"}

BULLET = re.compile(r"^\s*(?:[•‣⁃∙▪▫●◦■□·➢➤►▶✓✔*-]|[–—]|\d{1,2}[.)])\s+")


def normalize_heading(text: str) -> str:
    return " ".join(re.sub(r"[^a-z\s]", " ", text.lower().replace("&", " and ")).split())


def heading_of(line: dict, body_size: float) -> str | None:
    text = re.sub(r"[:：]$", "", line["text"].strip())
    if not text or len(text) > 48 or BULLET.search(line["text"]):
        return None
    normalized = normalize_heading(text)
    if not normalized or len(normalized.split(" ")) > 5:
        return None
    if normalized in HEADING_LOOKUP:
        return HEADING_LOOKUP[normalized]
    # "Work Experience & Internships", "Skills and Tools", "Education History": a known heading followed only by another
    # heading word. "Experience with React" is not a heading (the rest is not a heading word).
    for name, key in HEADING_LOOKUP.items():
        if normalized.startswith(f"{name} "):
            rest = re.sub(r"^and ", "", normalized[len(name):].strip())
            if rest in HEADING_LOOKUP or rest in HEADING_TAILS:
                return key
    # "WORK EXPERIENCE & INTERNSHIPS", "Skills / Tools": looks like a heading and starts with a known one.
    looks_like_heading = (text == text.upper() and re.search(r"[A-Z]", text)) or (body_size > 0 and line["size"] >= body_size + 1.5)
    if not looks_like_heading:
        return None
    for name, key in HEADING_LOOKUP.items():
        if normalized.startswith(f"{name} ") or normalized.endswith(f" {name}"):
            return key
    return None


# ---------------------------------------------------------------------------------------------------------------------
# Patterns

EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
PHONE = re.compile(r"(?:\+?\(?[0-9][0-9\s().-]{6,}[0-9])")
MONTHS = {"jan": "01", "feb": "02", "mar": "03", "apr": "04", "may": "05", "jun": "06", "jul": "07", "aug": "08", "sep": "09",
          "sept": "09", "oct": "10", "nov": "11", "dec": "12"}
DATE = (r"(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+(?:19|20)[0-9]{2}|(?:0?[1-9]|1[0-2])[/.-](?:19|20)[0-9]{2}"
        r"|(?:19|20)[0-9]{2}[/.-](?:0?[1-9]|1[0-2])\b|(?:19|20)[0-9]{2})")
OPEN_END = r"(?:present|current(?:ly)?|now|ongoing|today|date|till date|to date)"
RANGE = re.compile(rf"({DATE})\s*(?:-|–|—|to|until|~|→)\s*({DATE}|{OPEN_END})", re.I)
SINGLE_DATE = re.compile(rf"(?:expected|graduat(?:ed|ion)|class of|since)?\s*({DATE})", re.I)
LOCATION_WORDS = re.compile(r"^(remote|hybrid|on-?site|onsite|worldwide|anywhere)$", re.I)
JOB_WORDS = re.compile(
    r"\b(engineer|developer|programmer|manager|intern|internship|designer|analyst|lead|consultant|scientist|"
    r"architect|officer|specialist|assistant|director|founder|co-?founder|head|administrator|coordinator|"
    r"technician|associate|researcher|teacher|tutor|instructor|writer|editor|executive|representative|"
    r"accountant|auditor|nurse|doctor|lawyer|attorney|marketer|strategist|owner|president|vp|cto|ceo|cfo|coo|"
    r"chief|devops|sre|qa|tester|trainee|apprentice|fellow|volunteer|mentor|freelance(?:r)?|contractor|staff|"
    r"principal|senior|junior|supervisor|advisor|agent|operator|clerk|secretary|cashier|chef|driver|"
    r"technologist|ambassador|member|partner|product|support)\b",
    re.I,
)
SCHOOL_WORDS = re.compile(
    r"\b(university|universit[éey]|college|institute|institution|school|academy|polytechnic|politecnico|"
    r"bootcamp|faculty|hochschule|campus)\b",
    re.I,
)
DEGREE = re.compile(
    r"\b(ph\.?\s?d|doctorate|m\.?\s?sc|msc|m\.?\s?eng|meng|m\.?\s?a\b|m\.?\s?s\b|mba|master(?:'?s)?|b\.?\s?sc|"
    r"bsc|b\.?\s?eng|beng|b\.?\s?tech|btech|b\.?\s?a\b|b\.?\s?s\b|bachelor(?:'?s)?|associate(?:'?s)? degree|"
    r"hnd|ond|nce|diploma|certificate|a[- ]levels?|o[- ]levels?|ssce|waec|high school diploma|ged)\b\.?",
    re.I,
)
URL_LIKE = re.compile(
    r"\b(?:https?://)?(?:www\.)?(?:[a-z0-9-]+\.)+(?:com|dev|io|me|net|org|co|app|tech|xyz|ng|uk|ai|site|page|"
    r"blog|codes|design|so)(?:/[^\s|,;()]*)?",
    re.I,
)
COUNTRIES = json.loads(Path(__file__).with_name("countries.json").read_text("utf-8"))
SEGMENT_SPLIT = r"\s+[|·•–—]\s+|\s+-\s+|\s{3,}|\t+"


def clip(text: str | None, limit: int) -> str | None:
    value = " ".join((text or "").split())
    if not value:
        return None
    return value if len(value) <= limit else value[:limit - 1].rstrip() + "…"


def clip_all(items: list[str], limit: int, count: int) -> list[str]:
    return [value for item in items[:count] if (value := clip(item, limit))]


def filled(**fields) -> dict:
    """Only the fields that have a value."""
    return {key: value for key, value in fields.items() if value is not None}


def strip_bullet(text: str) -> str:
    return BULLET.sub("", text).strip()


def title_case(text: str) -> str:
    return re.sub(r"(^|[\s'-])([^\W\d_])", lambda match: match[1] + match[2].upper(), text.lower())


def normalize_date(token: str) -> str | None:
    """ "Jan 2022" gives 2022-01, "03/2021" gives 2021-03, "2020" gives 2020."""
    text = " ".join(re.sub(r"[.,]", " ", token.strip().lower()).split())
    if match := re.fullmatch(r"([a-z]+) ((?:19|20)[0-9]{2})", text):
        month = MONTHS.get(match[1][:4 if match[1].startswith("sept") else 3])
        return f"{match[2]}-{month}" if month else match[2]
    if match := re.fullmatch(r"([0-9]{1,2})[/ -]((?:19|20)[0-9]{2})", text):
        return f"{match[2]}-{match[1].zfill(2)}"
    if match := re.fullmatch(r"((?:19|20)[0-9]{2})[/ -]([0-9]{1,2})", text):
        return f"{match[1]}-{match[2].zfill(2)}"
    return text if re.fullmatch(r"(?:19|20)[0-9]{2}", text) else None


def find_dates(text: str) -> dict | None:
    """{start, end, text}; end is None for a job that is still going on."""
    if match := RANGE.search(text):
        still_open = re.fullmatch(OPEN_END, match[2].strip(), re.I)
        return {"start": normalize_date(match[1]), "end": None if still_open else normalize_date(match[2]), "text": match[0]}
    if match := SINGLE_DATE.search(text):
        return {"start": None, "end": normalize_date(match[1]), "text": match[0]}
    return None


def remove_text(text: str, part: str) -> str:
    text = re.sub(r"\(\s*\)", " ", text.replace(part, " ", 1) if part else text)
    text = re.sub(r"^\s*[|,–—·•-]\s*", "", re.sub(r"\s*[|,–—·•-]\s*$", "", text))
    return " ".join(text.split())


def phone_in(text: str) -> str | None:
    for candidate in PHONE.findall(text):
        digits = re.sub(r"[^0-9]", "", candidate)
        if re.fullmatch(r"\s*(?:19|20)[0-9]{2}\s*[-–]\s*(?:19|20)[0-9]{2}\s*", candidate):
            continue
        if 10 <= len(digits) <= 15 or (candidate.strip().startswith("+") and 8 <= len(digits) <= 15):
            return candidate.strip()
    return None


def urls_in(text: str) -> list[str]:
    found = []
    for match in URL_LIKE.finditer(EMAIL.sub(" ", text)):
        link = re.sub(r"[.)]+$", "", match[0])
        link = link if re.match(r"https?://", link, re.I) else f"https://{link}"
        try:
            if "." in (urlsplit(link).hostname or ""):
                found.append(link)
        except ValueError:
            pass
    return found


def location_of(segment: str) -> dict | None:
    text = re.sub(r"^(?:location|address|based in)\s*[:\-]?\s*", "", segment, flags=re.I).strip()
    if not text or re.search(r"\d|@", text) or len(text) > 60:
        return None
    parts = [part for part in re.split(r"\s*,\s*", text) if part]

    def place_name(part: str) -> bool:
        return part[0].isupper() and all(char.isalpha() or char in ".' -" for char in part) and len(part.split(" ")) <= 4

    if not 1 <= len(parts) <= 3 or not all(place_name(part) for part in parts):
        return None
    last = parts[-1]
    code = COUNTRIES.get(last.lower()) or (last if len(parts) > 1 and re.fullmatch(r"[A-Z]{2}", last) else None)
    if len(parts) == 1:
        return {"countryCode": code} if code else None
    region = (parts[1] if len(parts) == 3 else None) if code else ", ".join(parts[1:])
    return filled(city=parts[0], region=region, countryCode=code)


# ---------------------------------------------------------------------------------------------------------------------
# Sections

def split_sections(lines: list[dict]) -> tuple[list[dict], list[dict], int]:
    sizes = sorted(line["size"] for line in lines if line["size"] > 0)
    body_size = sizes[len(sizes) // 2] if sizes else 0
    keys = [heading_of(line, body_size) for line in lines]
    # A heading JobPilot does not know ("Volunteer Work", "Mentorship") is set in the same type as the known ones: give it
    # its own section so its lines do not run into the one above. Job titles in bold body type stay below that size.
    heading_size = min((line["size"] for line, key in zip(lines, keys) if key and line["size"] > body_size), default=float("inf"))

    def unknown_heading(line: dict) -> bool:
        text = line["text"].strip()
        return (line["size"] >= heading_size - 0.1 and len(text) <= 40 and not re.search(r"\d|@", text)
                and not BULLET.search(line["text"]) and len(text.split()) <= 5)

    header: list[dict] = []
    sections: list[dict] = []
    for line, known in zip(lines, keys):
        key = known or ("other" if sections and unknown_heading(line) else None)
        if key:
            sections.append({"key": key, "title": line["text"].strip(), "lines": []})
        else:
            (sections[-1]["lines"] if sections else header).append(line)
    return header, sections, sum(1 for key in keys if key)


# ---------------------------------------------------------------------------------------------------------------------
# Basics

def parse_basics(header: list[dict], everything: list[dict]) -> tuple[dict, list[str]]:
    basics: dict = {}
    used: set[int] = set()
    all_text = "\n".join(line["text"] for line in everything)
    if email := EMAIL.search(all_text):
        basics["email"] = email[0]
    # Contacts usually sit in the header; fall back to the whole CV (some put them in a sidebar "Contact" section).
    header_text = "\n".join(line["text"] for line in header)
    if phone := clip(phone_in(header_text) or phone_in(all_text), 40):
        basics["phone"] = phone
    # LinkedIn and GitHub profiles can be anywhere; a personal website only from the header (not a project's link).
    header_links = urls_in(header_text)
    profiles: dict[str, dict] = {}
    for link in dict.fromkeys(header_links + urls_in(all_text)):
        url = urlsplit(link)
        host = re.sub(r"^www\.", "", url.hostname or "")
        user = [part for part in url.path.split("/") if part]
        if host == "linkedin.com" and len(user) > 1 and user[0] == "in":
            profiles.setdefault("LinkedIn", {"network": "LinkedIn", "username": user[1], "url": f"https://www.linkedin.com/in/{user[1]}"})
        elif host == "github.com" and user:
            profiles.setdefault("GitHub", {"network": "GitHub", "username": user[0], "url": f"https://github.com/{user[0]}"})
        elif host not in ("linkedin.com", "github.com") and "url" not in basics and link in header_links:
            basics["url"] = url._replace(scheme=url.scheme.lower(), netloc=url.netloc.lower(), path=url.path or "/").geturl()
    if profiles:
        basics["profiles"] = list(profiles.values())

    for index, line in enumerate(header):
        text = line["text"].strip()
        contact = bool(EMAIL.search(text) or phone_in(text) or urls_in(text))
        if "name" not in basics:
            words = text.split()
            if (not contact and not re.search(r"\d", text) and 2 <= len(words) <= 5 and len(text) <= 60
                    and all(word == word.upper() or (word[0].isupper() and all(char.isalpha() or char in ".'-" for char in word)) for word in words)):
                basics["name"] = title_case(text) if text == text.upper() else text
                used.add(index)
                # The next short line that is not a contact line is the headline ("Full-Stack Engineer").
                following = header[index + 1]["text"].strip() if index + 1 < len(header) else ""
                if (following and len(following) <= 100 and len(following.split()) <= 12 and not EMAIL.search(following)
                        and not phone_in(following) and not urls_in(following) and not location_of(following)):
                    basics["label"] = re.sub(r"\s*[|·•]\s*", " · ", following)
                    used.add(index + 1)
                continue
        placed = False
        for segment in re.split(r"\s*[|·•;]\s*|\s{3,}", text):
            place = location_of(segment) if "location" not in basics and not EMAIL.search(segment) else None
            if place:
                basics["location"] = place
                placed = True
        if contact or placed:
            used.add(index)
    return basics, [line["text"].strip() for index, line in enumerate(header) if index not in used]


# ---------------------------------------------------------------------------------------------------------------------
# Entries (work, education, projects)

def split_entries(lines: list[dict], starts_new=lambda text, entry: False) -> list[dict]:
    """Splits a section into entries: a new one starts at a heading-like line after bullets, or at a second date line."""
    entries: list[dict] = []
    for line in lines:
        raw = line["text"].strip()
        if not raw:
            continue
        bullet = bool(BULLET.search(line["text"]))
        text = strip_bullet(raw) if bullet else raw
        dates = find_dates(text)
        prose = not bullet and not dates and len(text.split()) >= 12
        entry = entries[-1] if entries else None
        if (entry is None
                or (not bullet and not prose and (entry["bullets"] or entry["prose"]))
                or (not bullet and dates and entry["dates"])
                or (not bullet and not prose and starts_new(text, entry))):
            entry = {"header": [], "bullets": [], "prose": [], "dates": None}
            entries.append(entry)
        if bullet:
            entry["bullets"].append(text)
        elif prose:
            entry["prose"].append(text)
        elif dates and not entry["dates"]:
            entry["dates"] = dates
            if rest := remove_text(text, dates["text"]):
                entry["header"].append(rest)
        else:
            # A line without bullet or date after the header: a wrapped bullet or a one-line summary.
            entry["prose" if len(entry["header"]) >= 3 else "header"].append(text)
    return [entry for entry in entries if entry["header"] or entry["bullets"] or entry["prose"]]


def pieces(text: str) -> int:
    """Title, company and place pieces on one line: "Software Engineer, Paystack" and "Engineer at Paystack" are two."""
    return sum(1 for piece in re.split(rf"{SEGMENT_SPLIT}|,\s+|\s+(?:at|@)\s+", text, flags=re.I) if piece.strip())


def anchored_entries(lines: list[dict]) -> list[dict] | None:
    """Entries for a section written without bullet marks (common in Word CVs): each date line anchors one entry.

    The short lines just above it (or just below it, when every entry starts with its dates) are its title, company and
    place; all other lines are its description. None when no line looks like an entry's dates.
    """
    texts = [line["text"].strip() for line in lines if line["text"].strip()]
    # A year inside a sentence ("grew sales 30% in 2021") is not an entry's dates.
    dated = {index: dates for index, text in enumerate(texts)
             if (dates := find_dates(text)) and (RANGE.search(text) or len(text.split()) <= 6)}
    anchors = list(dated)
    if not anchors:
        return None
    dates_first = anchors[0] == 0

    def short(text: str) -> bool:
        return len(text.split()) <= 8 and not re.search(r"[.!?;]$", text)

    def rest_of(index: int) -> str:
        return remove_text(texts[index], dated[index]["text"])

    starts = []
    for position, anchor in enumerate(anchors):
        if dates_first or position == 0:
            starts.append(anchor if dates_first else 0)
            continue
        start = anchor
        wanted = max(0, 2 - pieces(rest_of(anchor)))
        while start > anchors[position - 1] + 1 and short(texts[start - 1]):
            place = bool(LOCATION_WORDS.search(texts[start - 1]) or location_of(texts[start - 1]))
            if not place and wanted <= 0:
                break
            start -= 1
            if not place:
                wanted -= pieces(texts[start])
        starts.append(start)

    entries = []
    for position, anchor in enumerate(anchors):
        below = texts[anchor + 1:starts[position + 1] if position + 1 < len(starts) else len(texts)]
        rest = rest_of(anchor)
        take = 0
        if dates_first:
            wanted = 2 - pieces(rest)
            while take < len(below) and wanted > 0 and short(below[take]):
                wanted -= pieces(below[take])
                take += 1
        entries.append({"header": texts[starts[position]:anchor] + ([rest] if rest else []) + below[:take],
                        "bullets": below[take:], "prose": [], "dates": dated[anchor]})
    return entries


def segments_of(header: list[str]) -> list[str]:
    segments = []
    for line in header:
        for segment in re.split(SEGMENT_SPLIT, line):
            at = re.match(r"(.+?)\s+(?:at|@)\s+(.+)$", segment, re.I)
            segments += [at[1], at[2]] if at and JOB_WORDS.search(at[1]) else [segment]
    return [clean for segment in segments if (clean := re.sub(r"^[,;:\s]+|[,;:\s]+$", "", segment))]


def dates_of(entry: dict) -> dict:
    dates = entry["dates"] or {}
    return {"startDate": dates.get("start"), "endDate": dates.get("end")}


def parse_work(lines: list[dict]) -> list[dict]:
    bulleted = any(BULLET.search(line["text"]) for line in lines)
    entries = split_entries(lines) if bulleted else anchored_entries(lines) or split_entries(lines)
    jobs = []
    for entry in entries:
        location = None
        rest: list[str] = []
        for segment in segments_of(entry["header"]):
            if not location and (LOCATION_WORDS.search(segment) or (location_of(segment) and not JOB_WORDS.search(segment))):
                location = segment
                continue
            halves = segment.split(", ")
            titled = not rest and len(halves) > 1 and JOB_WORDS.search(halves[0]) and not JOB_WORDS.search(halves[1])
            rest += halves[:2] if titled else [segment]
        at = next((index for index, segment in enumerate(rest) if JOB_WORDS.search(segment)), 0)
        job = filled(name=clip(next((segment for index, segment in enumerate(rest) if index != at), None), 200),
                     position=clip(rest[at] if rest else None, 200), location=clip(location, 200), **dates_of(entry),
                     summary=clip(" ".join(entry["prose"]), 4000), highlights=clip_all(entry["bullets"], 1000, 50))
        if "name" in job or "position" in job:
            jobs.append(job)
    return jobs


GRADE = re.compile(r"\b(?:c?gpa|grade)\s*[:\-]?\s*([0-9.]+\s*(?:/\s*[0-9.]+)?)", re.I)
HONOURS = re.compile(r"\b(first class(?: honou?rs)?|second class (?:upper|lower)(?: division)?|2:1|2:2|distinction|merit"
                     r"|summa cum laude|magna cum laude|cum laude)\b", re.I)


def parse_education(lines: list[dict]) -> list[dict]:
    def second_school(text: str, entry: dict) -> bool:
        return bool(SCHOOL_WORDS.search(text)) and any(SCHOOL_WORDS.search(line) for line in entry["header"])

    schools = []
    for entry in split_entries(lines, second_school):
        # "College of Art, Diploma" / "University of Lagos, B.Sc. Computer Science": school and degree in one comma list.
        segments = [part for segment in segments_of(entry["header"])
                    for part in (re.split(r"\s*,\s*", segment) if SCHOOL_WORDS.search(segment) and DEGREE.search(segment) else [segment])]
        everything = " | ".join(entry["header"] + entry["bullets"] + entry["prose"])
        institution = (next((segment for segment in segments if SCHOOL_WORDS.search(segment)), None)
                       or next((segment for segment in segments if not DEGREE.search(segment)), None))
        degree_segment = next((segment for segment in segments if segment != institution and DEGREE.search(segment)), None)
        grade = GRADE.search(everything) or HONOURS.search(everything)
        score = grade[0] if grade else None
        study_type = area = None
        if degree_segment:
            degree = DEGREE.search(degree_segment)
            study_type = " ".join(degree[0].split())
            area = degree_segment[degree.end():]
            area = area.replace(score, "", 1) if score else area
            area = re.sub(r"^\s*(?:\(\w+\))?\s*(?:in|of|,|-|–|:)?\s*", "", area, flags=re.I)
            area = re.sub(r"[\s,;(]+$", "", area).strip() or next(
                (segment for segment in segments if segment not in (institution, degree_segment, score)
                 and not LOCATION_WORDS.search(segment) and not location_of(segment)), None)
        courses_line = next((line for line in entry["bullets"] + entry["prose"] + entry["header"]
                             if re.match(r"(?:relevant )?(?:coursework|courses|modules)\s*:", line, re.I)), None)
        courses = clip_all(re.split(r"\s*[,;]\s*", courses_line.split(":", 1)[1].strip()), 200, 50) if courses_line else []
        school = filled(institution=clip(institution, 200), studyType=clip(study_type, 200), area=clip(area, 200), **dates_of(entry),
                        score=clip(score, 40), courses=courses or None)
        if "institution" in school or "studyType" in school:
            schools.append(school)
    return schools


def parse_projects(lines: list[dict]) -> list[dict]:
    projects = []
    for entry in split_entries(lines):
        everything = entry["header"] + entry["bullets"] + entry["prose"]
        url = next((link for line in everything for link in urls_in(line)), None)
        stack_line = next((line for line in everything if re.match(r"(?:tech(?:nologies)?|stack|tech stack|built with|tools)\s*:", line, re.I)), None)
        segments = segments_of([URL_LIKE.sub("", line).strip() for line in entry["header"] if line != stack_line])
        keyword_segment = next((segment for segment in segments[1:] if "," in segment), None)
        keyword_text = stack_line.split(":", 1)[1].strip() if stack_line else keyword_segment or ""
        summary = [segment for segment in segments[1:] if segment != keyword_segment] + entry["prose"]
        project = filled(name=clip(segments[0] if segments else None, 200), url=url, summary=clip(" ".join(summary), 4000), **dates_of(entry),
                         highlights=clip_all([line for line in entry["bullets"] if line != stack_line], 1000, 50),
                         keywords=clip_all(re.split(r"\s*[,;/]\s*", keyword_text), 80, 50) or None)
        if "name" in project:
            projects.append(project)
    return projects


def parse_skills(lines: list[dict]) -> tuple[list[dict], list[str]]:
    groups: dict[str, dict] = {}
    unplaced = []

    def add(group_name: str, words: list[str]) -> None:
        group = groups.get(group_name.lower()) or {"name": group_name, "keywords": []}
        for word in words:
            clean = clip(re.sub(r"^[-–•·\s]+|[.\s]+$", "", word), 80)
            if clean and len(group["keywords"]) < 50 and clean.lower() not in (known.lower() for known in group["keywords"]):
                group["keywords"].append(clean)
        if group["keywords"]:
            groups[group_name.lower()] = group

    for line in lines:
        text = strip_bullet(line["text"].strip())
        if not text:
            continue
        if category := re.match(r"([^:]{2,40}):\s*(.+)$", text):
            add(category[1].strip(), re.split(r"\s*[,;|•·]\s*", category[2]))
            continue
        parts = [part for part in re.split(r"\s*[,;|•·]\s*|\s{3,}", text) if part]
        if len(parts) > 1 or len(text.split()) <= 4:
            add("Skills", parts)
        else:
            unplaced.append(text)
    return list(groups.values())[:40], unplaced


def parse_certificates(lines: list[dict]) -> list[dict]:
    certificates = []
    for text in [clean for line in lines if (clean := strip_bullet(line["text"].strip()))][:40]:
        dates = find_dates(text) or {}
        url = next(iter(urls_in(text)), None)
        rest = remove_text(re.sub(r"(?:https?://)?\S+\.\S+", "", text, count=1) if url else text, dates.get("text", ""))
        parts = [part.strip() for part in re.split(r"\s+[|–—-]\s+|\s*,\s*(?=[A-Za-z])|\s+(?:by|from)\s+", rest, flags=re.I) if part.strip()]
        certificate = filled(name=clip(parts[0] if parts else None, 200), issuer=clip(parts[1] if len(parts) > 1 else None, 200),
                             date=dates.get("end") or dates.get("start"), url=url)
        if "name" in certificate:
            certificates.append(certificate)
    return certificates


def parse_languages(lines: list[dict]) -> list[dict]:
    items = [item for line in lines for item in re.split(r"\s*[,;|•·]\s*(?![^()]*\))", strip_bullet(line["text"].strip())) if item]
    languages = []
    for item in items[:40]:
        match = re.fullmatch(r"((?:[^\W\d_]| ){2,40}?)\s*(?:\(([^)]+)\)|[:\-–—]\s*(.+))?", item)
        language = filled(language=clip(match[1] if match else item, 60), fluency=clip(match[2] or match[3], 60) if match else None)
        if "language" in language and len(language["language"].split(" ")) <= 3:
            languages.append(language)
    return languages


# ---------------------------------------------------------------------------------------------------------------------

def parse_cv(raw_lines: list[dict]) -> dict:
    """Turns CV lines into {resume, report}: a JSON Resume draft plus what was found. Never raises on odd input."""
    lines = [{"text": text, "size": line["size"]} for line in raw_lines if (text := " ".join(line["text"].split()))][:2_000]
    header, sections, headings = split_sections(lines)
    basics, leftover = parse_basics(header, lines)
    counts = {"basics": len(header)}
    unplaced = len(leftover)
    not_imported = list(leftover)
    draft: dict = {"basics": basics}
    entry_parsers = {"work": parse_work, "education": parse_education, "projects": parse_projects,
                     "certificates": parse_certificates, "languages": parse_languages}
    for section in sections:
        key, body = section["key"], section["lines"]
        counts[key] = counts.get(key, 0) + len(body)
        if key == "summary":
            if summary := clip(" ".join([basics.get("summary", ""), *(strip_bullet(line["text"]) for line in body)]), 4000):
                basics["summary"] = summary
        elif key in entry_parsers:
            draft[key] = (draft.get(key, []) + entry_parsers[key](body))[:40]
        elif key == "skills":
            groups, extra = parse_skills(body)
            unplaced += len(extra)
            not_imported += extra
            known = draft.setdefault("skills", []) if groups else []
            for group in groups:
                existing = next((item for item in known if item["name"].lower() == group["name"].lower()), None)
                if existing:
                    existing["keywords"] = list(dict.fromkeys(existing["keywords"] + group["keywords"]))[:50]
                elif len(known) < 40:
                    known.append(group)
        else:
            not_imported += [section["title"], *(line["text"] for line in body)]
    return {"resume": draft, "report": {"sections": counts, "unplaced": unplaced, "headingsFound": headings,
                                        "notImported": clip_all(not_imported, 300, 100)}}
