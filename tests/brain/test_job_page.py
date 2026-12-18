"""Reading odd job pages. The usual ones are tested through TypeScript (tests/instant-apply.test.ts, not-a-job)."""
import html
import json
import unittest

from jobpilot_brain.job_page import read_page


def read(posting) -> dict:
    return read_page(f'<script type="application/ld+json">{json.dumps(posting)}</script>', "https://x.example/job")


class JobPageTest(unittest.TestCase):
    def test_escaped_descriptions_read_like_plain_ones(self):
        description = "<p>You&#x2019;ll build APIs</p><h3>Requirements</h3><ul><li>Go &amp; SQL</li><li>5 &lt; 10</li></ul>"
        for escaped in (description, html.escape(description), html.escape(html.escape(description))):
            job = read({"@type": "JobPosting", "title": "Engineer", "description": escaped})["job"]
            self.assertEqual(job["description"], "You’ll build APIs Requirements Go & SQL 5 < 10")
            self.assertEqual(job["requirements"], ["Go & SQL", "5 < 10"])

    def test_unexpected_shapes_never_fail(self):
        for value in (None, 7, True, "text", [], {}, [None], {"name": None}, float("nan")):
            posting = dict.fromkeys(["title", "description", "hiringOrganization", "jobLocation", "employmentType", "datePosted", "skills",
                                     "educationRequirements", "experienceRequirements", "applicantLocationRequirements"], value)
            self.assertEqual(read({"@type": ["Thing", "JobPosting"], "jobLocationType": "TELECOMMUTE", **posting})["method"], "JSON_LD")
        for block in ("{", "[" * 100_000, "null", '{"@type":"Thing"}', '{"@graph":7}'):
            self.assertEqual(read_page(f'<title>Page</title><script type="application/ld+json">{block}</script>', "https://x.example")["method"], "HTML_METADATA")


if __name__ == "__main__":
    unittest.main()
