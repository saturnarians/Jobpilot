"""python -m jobpilot_brain <task>: reads the input from stdin and writes one JSON object to stdout.

Tasks get only what they need on stdin. They have no database, no keys and no settings.
"""
import json
import resource
import sys

MEMORY_LIMIT = 768 * 1024 * 1024


def read_cv(kind: str) -> dict:
    from .cv_parse import parse_cv
    from .cv_text import docx_lines, pdf_lines

    data = sys.stdin.buffer.read()
    try:
        lines = pdf_lines(data) if kind == "pdf" else docx_lines(data)
    except ModuleNotFoundError:  # JobPilot's own setup is incomplete, not the user's file
        raise
    except Exception:  # any broken or hostile file; the library's message can quote the file, so it is not passed on
        return {"error": "FAILED"}
    # Scanned CVs (images only) have no text layer: say so rather than importing nothing.
    if sum(1 for line in lines if line["text"].strip()) < 3:
        return {"error": "NO_TEXT"}
    return {"lines": lines, **parse_cv(lines)}


def read_job_page() -> dict:
    from .job_page import read_page, read_snapshot

    data = json.load(sys.stdin.buffer)
    return read_snapshot(data["snapshot"]) if "snapshot" in data else read_page(data["html"], data["url"])


TASKS = {"cv-pdf": lambda: read_cv("pdf"), "cv-docx": lambda: read_cv("docx"), "job-page": read_job_page}


def main() -> None:
    resource.setrlimit(resource.RLIMIT_AS, (MEMORY_LIMIT, MEMORY_LIMIT))
    result = TASKS[sys.argv[1]]()
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8", "replace"))


if __name__ == "__main__":
    main()
