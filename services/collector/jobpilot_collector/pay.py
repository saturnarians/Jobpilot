"""Pay ranges for collected jobs (docs/features/job-sources.md#pay).

Two ways in, always labelled so the UI can say where a number came from:

* ``STRUCTURED``: the source's own pay fields (Ashby compensation, Lever salaryRange, Himalayas and Jobicy salary).
* ``TEXT``: a careful reading of the description, used when there are no structured fields (Greenhouse, many others).

The text parser is deliberately strict: a number counts only with a currency next to it AND salary wording nearby
("salary", "compensation", "pay range", "base", "per year", "/hr"), so "$100M raised", "401(k)" and "10+ years" never
become pay. When a posting lists several ranges (pay zones by location) in one currency and period, the overall low and
high are kept.
"""
from __future__ import annotations

import re
from typing import Any

PERIODS = ("YEAR", "MONTH", "WEEK", "DAY", "HOUR")
_PERIOD_WORDS = {
    "YEAR": ("year", "yr", "annual", "annually", "annum", "yearly", "per-year", "1 year", "p.a", "pa"),
    "MONTH": ("month", "monthly", "mo", "per-month"),
    "WEEK": ("week", "weekly", "wk"),
    "DAY": ("day", "daily"),
    "HOUR": ("hour", "hourly", "hr", "per-hour"),
}
_SYMBOLS = {"$": "USD", "US$": "USD", "£": "GBP", "€": "EUR", "₦": "NGN", "₹": "INR", "C$": "CAD", "CA$": "CAD", "A$": "AUD", "AU$": "AUD", "¥": "JPY", "CHF": "CHF"}
_CODES = ("USD", "GBP", "EUR", "CAD", "AUD", "NGN", "INR", "CHF", "SEK", "NOK", "DKK", "PLN", "SGD", "NZD", "JPY", "BRL", "MXN", "ZAR", "KES", "GHS")
# Big enough to be plausible pay, small enough to reject funding rounds; per year in the currency's own units.
_MAX_YEARLY = 5_000_000


def period_from(value: Any) -> str | None:
    """Maps a provider's interval ("1 YEAR", "per-year-salary", "hourly", "annual") to one of PERIODS."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip().lower()
    if text in {"none", "one-time", "one time"}:
        return None
    for period, words in _PERIOD_WORDS.items():
        if any(re.search(rf"(^|[^a-z]){re.escape(word)}([^a-z]|$)", text) for word in words):
            return period
    return None  # includes "fortnightly", which structured() converts to a yearly figure itself


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value) if value > 0 else None
    if isinstance(value, str):
        try:
            number = float(value.replace(",", "").strip())
        except ValueError:
            return None
        return number if number > 0 else None
    return None


def structured(min_value: Any, max_value: Any, currency: Any, period: Any) -> dict[str, Any] | None:
    """A pay dict from a source's own fields, or None when they are missing or implausible."""
    low, high = _number(min_value), _number(max_value)
    if low is None and high is None:
        return None
    low, high = low or high, high or low
    if low > high:
        low, high = high, low
    code = currency.strip().upper() if isinstance(currency, str) and re.fullmatch(r"[A-Za-z]{3}", currency.strip()) else None
    raw_period = period.strip().lower() if isinstance(period, str) else ""
    if raw_period in {"fortnightly", "biweekly", "bi-weekly"}:
        low, high, normalized = low * 26, high * 26, "YEAR"  # two-weekly amounts, shown per year
    else:
        normalized = period_from(period) or _infer_period(high)
    return _plausible({"min": round(low, 2), "max": round(high, 2), "currency": code, "period": normalized, "source": "STRUCTURED"})


def _infer_period(high: float) -> str:
    # A bare number: hourly if it is small, yearly otherwise (the convention of every source here).
    return "HOUR" if high < 500 else "YEAR"


def _plausible(pay: dict[str, Any]) -> dict[str, Any] | None:
    yearly = {"YEAR": 1, "MONTH": 12, "WEEK": 52, "DAY": 260, "HOUR": 2080}[pay["period"]]
    if pay["max"] * yearly > _MAX_YEARLY * (1000 if pay["currency"] in {"NGN", "INR", "JPY"} else 1):
        return None
    if pay["max"] > pay["min"] * 20:  # "$20 - $500,000" is a parsing accident, not a range
        return None
    return pay


# ---- Text -----------------------------------------------------------------------------------------------------------

_CURRENCY = r"(?P<cur>US\$|CA\$|AU\$|C\$|A\$|[$£€₦₹¥]|(?:" + "|".join(_CODES) + r")\b)"
_AMOUNT = r"(?P<{name}>\d{{1,3}}(?:[,.\s]\d{{3}})+(?:\.\d{{1,2}})?|\d+(?:\.\d{{1,2}})?)\s*(?P<{name}k>[kK]\b)?"
_RANGE = re.compile(
    _CURRENCY + r"\s?" + _AMOUNT.format(name="a")
    + r"(?:\s*(?:-|–|—|to|and)\s*(?:" + _CURRENCY.replace("cur", "cur2") + r"\s?)?" + _AMOUNT.format(name="b") + r")?"
    + r"(?:\s*(?P<code>" + "|".join(_CODES) + r")\b)?"
    + r"(?:\s*(?:per|/|a|an)\s*(?P<per>year|yr|annum|month|mo|week|wk|day|hour|hr)\b|\s+(?P<per2>annually|yearly|monthly|hourly|weekly|daily)\b)?",
    re.IGNORECASE,
)
_CONTEXT = re.compile(r"salary|salaries|compensation|pay (?:range|band|scale|rate)|base pay|base salary|\bbase\b|\bOTE\b|on-target|hourly rate|"
                      r"per (?:year|annum|hour|month)|annual|wage|remuneration|\bgross\b|package", re.IGNORECASE)
_NOT_PAY = re.compile(r"funding|raised|revenue|valuation|series [a-d]|million|billion|\bARR\b|customers|401\s*\(?k|budget|investors?", re.IGNORECASE)


def _to_number(digits: str, k: str | None) -> float | None:
    clean = re.sub(r"[,\s]", "", digits)
    # "120.000" (European thousands) vs "12.50" (decimal)
    if re.fullmatch(r"\d{1,3}(?:\.\d{3})+", clean):
        clean = clean.replace(".", "")
    try:
        value = float(clean)
    except ValueError:
        return None
    return value * 1000 if k else value


def parse_pay_text(text: str | None) -> dict[str, Any] | None:
    """The pay range stated in a description, or None. Strict on purpose (see the module docstring)."""
    if not text:
        return None
    found: list[dict[str, Any]] = []
    for match in _RANGE.finditer(text[:30_000]):
        window = text[max(0, match.start() - 120):match.end() + 60]
        if not _CONTEXT.search(window) or _NOT_PAY.search(text[max(0, match.start() - 40):match.end() + 25]):
            continue
        symbol = match.group("cur")
        code = (match.group("code") or "").upper() or _SYMBOLS.get(symbol.upper() if len(symbol) > 1 else symbol) or (symbol.upper() if symbol.upper() in _CODES else None)
        low = _to_number(match.group("a"), match.group("ak"))
        high = _to_number(match.group("b"), match.group("bk") or match.group("ak")) if match.group("b") else low
        if not low or not high:
            continue
        if match.group("b") is None and not (match.group("per") or match.group("per2")):
            continue  # a single amount needs "per year"/"hourly" to count
        if high < low:
            low, high = high, low
        per = (match.group("per") or match.group("per2") or "").lower()
        period = period_from(per) if per else _infer_period(high)
        if period == "YEAR" and high < 1000:
            continue  # "$40 - $60" with no period is an hourly rate we cannot be sure of; "$45k" already scaled
        pay = _plausible({"min": round(low, 2), "max": round(high, 2), "currency": code, "period": period, "source": "TEXT"})
        if pay:
            found.append(pay)
    if not found:
        return None
    first = found[0]
    same = [pay for pay in found if pay["currency"] == first["currency"] and pay["period"] == first["period"]]
    return {**first, "min": min(pay["min"] for pay in same), "max": max(pay["max"] for pay in same)}


def from_record(raw: dict[str, Any], description: str | None) -> dict[str, Any] | None:
    """The pay for a canonical record: the provider's structured pay when present, else the description's."""
    candidate = raw.get("pay")
    if isinstance(candidate, dict):
        pay = structured(candidate.get("min"), candidate.get("max"), candidate.get("currency"), candidate.get("period"))
        if pay:
            return pay
    return parse_pay_text(description)
