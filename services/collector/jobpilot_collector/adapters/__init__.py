"""Optional fetch adapters for explicitly authorized job sources."""
from .config import AdapterSettings, SourcePolicy
from .registry import fetch_page, available_adapters

__all__ = ["AdapterSettings", "SourcePolicy", "fetch_page", "available_adapters"]
