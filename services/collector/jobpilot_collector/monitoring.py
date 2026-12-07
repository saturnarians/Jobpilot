"""Outside heartbeat pings for the collector (docs/operations/monitoring.md).

A "dead-man's switch" (healthchecks.io, an Uptime Kuma push monitor, ...) alerts when pings stop. Pings are
best-effort: a monitoring outage never stops collection.
"""
from __future__ import annotations

import ipaddress
from urllib.parse import urlparse

import httpx


def read_heartbeat_url(raw: str | None) -> str | None:
    """https only, or http to a host on this machine or private network (a self-hosted Uptime Kuma)."""
    value = (raw or "").strip()
    if not value:
        return None
    parsed = urlparse(value)
    host = parsed.hostname or ""
    local = host in {"localhost", "uptime-kuma"} or "." not in host
    try:
        local = local or ipaddress.ip_address(host).is_private or ipaddress.ip_address(host).is_loopback
    except ValueError:
        pass
    if parsed.scheme != "https" and not (parsed.scheme == "http" and local):
        raise ValueError("JOBPILOT_HEARTBEAT_URL_COLLECTOR must use https (http only for a self-hosted monitor on this network).")
    return value


def ping_heartbeat(url: str | None, client: httpx.Client | None = None) -> bool:
    if not url:
        return False
    try:
        if client is not None:
            return client.get(url, timeout=5.0).is_success
        with httpx.Client(timeout=5.0, follow_redirects=False) as own:
            return own.get(url).is_success
    except httpx.HTTPError:
        return False
