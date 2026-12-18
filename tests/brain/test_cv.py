"""The CV parser and the page layout rules. Reading real files is tested through TypeScript in tests/cv-import.test.ts."""
import unittest

from jobpilot_brain.cv_parse import normalize_date, parse_cv
from jobpilot_brain.cv_text import layout_page

CV = """ADA OKAFOR
Full-Stack Engineer
Lagos, Nigeria | ada.okafor@example.com | +234 801 234 5678
linkedin.com/in/ada-okafor | github.com/adaokafor | adaokafor.dev

PROFESSIONAL SUMMARY
Full-stack engineer with four years of experience building payment APIs and dashboards in TypeScript and Node.js.

WORK EXPERIENCE
Software Engineer | Paystack                                   Jan 2022 – Present
Lagos, Nigeria
• Built a Fastify service that settles 2M transactions a day
• Cut p95 latency by 40% with Redis caching
Backend Developer Intern, Flutterwave
06/2020 - 12/2021
- Wrote BullMQ workers for payout retries

EDUCATION
University of Lagos
B.Sc. Computer Science, Second Class Upper    2016 - 2020
Relevant coursework: Algorithms, Databases

SKILLS
Languages: TypeScript, JavaScript, SQL
Tools: Docker, Redis, Postgres

PROJECTS
JobPilot | TypeScript, SQLite, Playwright
AI job application assistant that fills forms. https://github.com/saturnarians/jobpilot
• Built a Stagehand form filler

CERTIFICATIONS
AWS Certified Cloud Practitioner - Amazon Web Services, 2023

LANGUAGES
English (Native), Igbo (Fluent), French - Basic

REFERENCES
Available on request"""


def read(text: str) -> dict:
    return parse_cv([{"text": line, "size": 0} for line in text.split("\n")])


def pick(items: list[dict], *keys: str) -> list[list]:
    return [[item.get(key) for key in keys] for item in items]


class ParserTest(unittest.TestCase):
    maxDiff = None

    def test_typical_one_column_cv(self):
        parsed = read(CV)
        resume = parsed["resume"]
        self.assertEqual(resume["basics"], {
            "name": "Ada Okafor", "label": "Full-Stack Engineer", "email": "ada.okafor@example.com", "phone": "+234 801 234 5678",
            "url": "https://adaokafor.dev/", "location": {"city": "Lagos", "countryCode": "NG"},
            "summary": "Full-stack engineer with four years of experience building payment APIs and dashboards in TypeScript and Node.js.",
            "profiles": [{"network": "LinkedIn", "username": "ada-okafor", "url": "https://www.linkedin.com/in/ada-okafor"},
                         {"network": "GitHub", "username": "adaokafor", "url": "https://github.com/adaokafor"}]})
        self.assertEqual(resume["work"], [
            {"name": "Paystack", "position": "Software Engineer", "location": "Lagos, Nigeria", "startDate": "2022-01",
             "highlights": ["Built a Fastify service that settles 2M transactions a day", "Cut p95 latency by 40% with Redis caching"]},
            {"name": "Flutterwave", "position": "Backend Developer Intern", "startDate": "2020-06", "endDate": "2021-12",
             "highlights": ["Wrote BullMQ workers for payout retries"]}])
        self.assertEqual(resume["education"], [{"institution": "University of Lagos", "studyType": "B.Sc.", "area": "Computer Science", "startDate": "2016",
                                                "endDate": "2020", "score": "Second Class Upper", "courses": ["Algorithms", "Databases"]}])
        self.assertEqual(resume["skills"], [{"name": "Languages", "keywords": ["TypeScript", "JavaScript", "SQL"]},
                                            {"name": "Tools", "keywords": ["Docker", "Redis", "Postgres"]}])
        self.assertEqual(resume["projects"], [{"name": "JobPilot", "url": "https://github.com/saturnarians/jobpilot",
                                               "summary": "AI job application assistant that fills forms.", "highlights": ["Built a Stagehand form filler"],
                                               "keywords": ["TypeScript", "SQLite", "Playwright"]}])
        self.assertEqual(resume["certificates"], [{"name": "AWS Certified Cloud Practitioner", "issuer": "Amazon Web Services", "date": "2023"}])
        self.assertEqual(resume["languages"], [{"language": "English", "fluency": "Native"}, {"language": "Igbo", "fluency": "Fluent"},
                                               {"language": "French", "fluency": "Basic"}])
        self.assertEqual((parsed["report"]["headingsFound"], parsed["report"]["unplaced"]), (8, 0))

    def test_dates_heading_variants_and_odd_input(self):
        self.assertEqual([normalize_date(text) for text in ["Jan 2022", "September 2019", "sept. 2018", "03/2021", "2021-3", "2020", "Spring"]],
                         ["2022-01", "2019-09", "2018-09", "2021-03", "2021-03", "2020", None])
        variant = read("John Smith\njohn@example.co.uk\n\nEmployment History:\nACME LTD — Senior Data Analyst\nMarch 2018 to Current\n* Led a team of 4\n"
                       "Technical Skills\nPython | SQL | Tableau\nWork Experience & Internships\nLead Engineer at Initech   2015 – 2018")["resume"]
        self.assertEqual(pick(variant["work"], "position", "name", "startDate", "endDate"),
                         [["Senior Data Analyst", "ACME LTD", "2018-03", None], ["Lead Engineer", "Initech", "2015", "2018"]])
        self.assertEqual(variant["skills"], [{"name": "Skills", "keywords": ["Python", "SQL", "Tableau"]}])
        header_only = read("Jane Doe\njane@example.com\nSome text with no headings at all, written as a single paragraph about everything.")
        self.assertEqual((header_only["resume"]["basics"]["name"], header_only["report"]["headingsFound"]), ("Jane Doe", 0))
        for junk in ["", "%%%%\n12345\n", "x" * 10_000, "\n".join(f"EXPERIENCE\nline {i} 2020 - 2021" for i in range(5_000))]:
            read(junk)  # never raises
        # Year ranges are not phone numbers; bad links are dropped instead of failing the whole CV.
        tricky = read("Sam Lee\n2019 - 2021\nhttp://exa mple\nEDUCATION\nCollege of Art, Diploma, 2010")["resume"]
        self.assertNotIn("phone", tricky["basics"])
        self.assertEqual(tricky["education"][0]["institution"], "College of Art")

    def test_accented_school(self):
        resume = read("Jane Doe\nj@x.com\nEDUCATION\nUniversité de Paris — M.Sc. in Data Science\n2013 - 2015")["resume"]
        self.assertEqual(pick(resume["education"], "institution", "studyType", "area"), [["Université de Paris", "M.Sc.", "Data Science"]])

    def test_jobs_without_bullets_and_unknown_sections(self):
        above = read("Jane Doe\njane@x.com\nEXPERIENCE\nSoftware Engineer\nPaystack\nLagos, Nigeria\nJan 2022 - Present\nBuilt payment APIs\nLed code reviews\n"
                     "Backend Developer\nFlutterwave\nJun 2019 - Dec 2021\nWrote payout workers")["resume"]
        self.assertEqual(pick(above["work"], "position", "name", "location", "startDate", "endDate", "highlights"), [
            ["Software Engineer", "Paystack", "Lagos, Nigeria", "2022-01", None, ["Built payment APIs", "Led code reviews"]],
            ["Backend Developer", "Flutterwave", None, "2019-06", "2021-12", ["Wrote payout workers"]]])
        first = read("Jane Doe\njane@x.com\nEXPERIENCE\nJan 2022 - Present\nSoftware Engineer\nPaystack\nBuilt payment APIs\nJun 2019 - Dec 2021\n"
                     "Backend Developer, Flutterwave\nGrew payouts 30% in 2021 across six markets in Africa")["resume"]
        self.assertEqual(pick(first["work"], "position", "name", "highlights"), [
            ["Software Engineer", "Paystack", ["Built payment APIs"]],
            ["Backend Developer", "Flutterwave", ["Grew payouts 30% in 2021 across six markets in Africa"]]])
        # A heading in the same type as the known ones starts its own section, even with a name JobPilot does not know.
        sized = parse_cv([{"text": text, "size": size} for text, size in [
            ("Jane Doe", 20), ("jane@x.com", 10), ("EXPERIENCE", 14), ("Software Engineer | Paystack   Jan 2022 - Present", 11), ("• Built APIs", 10),
            ("Mentorship", 14), ("Taught kids to code at a library", 10), ("AWARDS", 14), ("Best intern 2020", 10)]])
        self.assertEqual(pick(sized["resume"]["work"], "highlights"), [[["Built APIs"]]])
        self.assertEqual(sized["report"]["notImported"], ["Mentorship", "Taught kids to code at a library", "AWARDS", "Best intern 2020"])


class LayoutTest(unittest.TestCase):
    def test_columns(self):
        def run(text, x, y, size=10):
            return {"text": text, "x": x, "y": y, "width": len(text) * size * 0.5, "size": size}

        # Left sidebar (x 40-200) and main column (x 240+), side by side from y 740 down, under a full-width header.
        runs = [run("Ada Okafor", 40, 800, 18), run("ada@example.com | +234 801 234 5678 | Lagos, Nigeria", 40, 780),
                run("SKILLS", 40, 740), run("TypeScript, Node.js", 40, 725), run("Redis, Postgres", 40, 710), run("LANGUAGES", 40, 680), run("English (Native)", 40, 665),
                run("EXPERIENCE", 240, 740), run("Software Engineer | Paystack", 240, 725), run("Jan 2022 - Present", 470, 725), run("- Built settlement APIs", 240, 710),
                run("EDUCATION", 240, 680), run("University of Lagos", 240, 665), run("B.Sc. Computer Science 2016 - 2020", 240, 650), run("- Graduated top 5%", 240, 600)]
        self.assertEqual([line["text"] for line in layout_page(runs, 595)], [
            "Ada Okafor", "ada@example.com | +234 801 234 5678 | Lagos, Nigeria",
            "SKILLS", "TypeScript, Node.js", "Redis, Postgres", "LANGUAGES", "English (Native)",
            "EXPERIENCE", "Software Engineer | Paystack   Jan 2022 - Present", "- Built settlement APIs", "EDUCATION", "University of Lagos",
            "B.Sc. Computer Science 2016 - 2020", "- Graduated top 5%"])
        one = layout_page([run("Ada Okafor", 40, 800), run("EXPERIENCE", 40, 760), run("Engineer, Acme", 40, 745), run("2020 - 2021", 400, 745)], 595)
        self.assertEqual([line["text"] for line in one], ["Ada Okafor", "EXPERIENCE", "Engineer, Acme   2020 - 2021"])


if __name__ == "__main__":
    unittest.main()
