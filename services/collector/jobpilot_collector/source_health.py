"""Decides whether broken job sources need a maintainer, from this week's and last week's live checks.

    python -m jobpilot_collector.source_health --current report.json [--previous last-week.json] \\
        --decision decision.json --issue-body issue.md

A source is *confirmed broken* when it failed in both reports, so a board that is down for an afternoon never
raises an alert. EMPTY (a real board with no openings) is not a failure. The workflow
(.github/workflows/job-sources.yml) opens, updates or closes one GitHub issue from the decision.
"""
from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

FAILING = {"NOT_FOUND", "HTTP_ERROR", "ERROR"}
MARKER = "<!-- jobpilot:job-sources-health -->"

ADVICE = {
    "NOT_FOUND": "The board was removed or renamed. Remove the entry from `services/collector/sources/registry.json`, "
                 "or put the company's name in `discover-candidates.txt` to find its new board.",
    "HTTP_ERROR": "The provider answered with an error. If it keeps failing, set `\"enabled\": false` on the entry.",
    "ERROR": "The request failed or the response was not in the expected format. Check the provider's API; "
             "if its format changed, update `providers.py`.",
}


def decide(current: list[dict[str, Any]], previous: list[dict[str, Any]] | None) -> dict[str, Any]:
    failing_now = {item["source"]: item for item in current if item.get("status") in FAILING}
    failing_before = {item["source"] for item in previous or [] if item.get("status") in FAILING}
    confirmed = [failing_now[source] for source in sorted(failing_now) if source in failing_before]
    watching = [failing_now[source] for source in sorted(failing_now) if source not in failing_before]
    ok = sum(1 for item in current if item.get("status") == "OK")
    return {
        "action": "open_or_update" if confirmed else "close",
        "confirmed": confirmed,
        "watching": watching,
        "checked": len(current),
        "ok": ok,
        "empty": sum(1 for item in current if item.get("status") == "EMPTY"),
        "had_previous": previous is not None,
    }


def render_issue(decision: dict[str, Any], *, run_url: str | None = None, now: datetime | None = None) -> str:
    when = (now or datetime.now(timezone.utc)).strftime("%Y-%m-%d")
    lines = [
        MARKER,
        f"The weekly live check on {when} found **{len(decision['confirmed'])} job source(s) failing two checks in a row**. "
        f"{decision['ok']} of {decision['checked']} sources are fine ({decision['empty']} have no openings right now, which is normal).",
        "",
        "Users are not affected: the collector keeps going past failing sources, and their jobs expire. "
        "But these sources add nothing until they are fixed.",
        "",
        "| Source | Company | Status | HTTP | What to do |",
        "|---|---|---|---|---|",
    ]
    for item in decision["confirmed"]:
        lines.append(f"| `{item['source']}` | {item.get('company') or '—'} | {item['status']} | {item.get('http', item.get('error', ''))} | {ADVICE[item['status']]} |")
    if decision["watching"]:
        lines += ["", f"Also failing this week for the first time (alerted next week if they still fail): "
                  + ", ".join(f"`{item['source']}`" for item in decision["watching"]) + "."]
    lines += ["", "This issue updates itself every Monday and closes when the confirmed sources pass again."]
    if run_url:
        lines.append(f"Latest check: {run_url}")
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--current", type=Path, required=True)
    parser.add_argument("--previous", type=Path, help="Last week's report; omitted or missing means none yet.")
    parser.add_argument("--decision", type=Path, required=True)
    parser.add_argument("--issue-body", type=Path, required=True)
    parser.add_argument("--run-url")
    args = parser.parse_args(argv)
    current = json.loads(args.current.read_text(encoding="utf-8"))
    previous = json.loads(args.previous.read_text(encoding="utf-8")) if args.previous and args.previous.exists() else None
    decision = decide(current, previous)
    args.decision.write_text(json.dumps(decision, indent=2), encoding="utf-8")
    args.issue_body.write_text(render_issue(decision, run_url=args.run_url), encoding="utf-8")
    print(json.dumps({key: (len(value) if isinstance(value, list) else value) for key, value in decision.items()}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
