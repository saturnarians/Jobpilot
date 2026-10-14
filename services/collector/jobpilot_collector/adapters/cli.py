"""Local CLI for enabling and inspecting collection adapters before the UI exists."""
from __future__ import annotations

import argparse
import importlib.util
import os
import sys
from pathlib import Path

from .config import ADAPTERS, AdapterSettings, local_settings_path

OPTIONAL_MODULES = {
    "crawl4ai": "crawl4ai",
    "scrapling": "scrapling.fetchers",
    "cloakbrowser": "playwright.async_api",
}


def _read_settings(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return values
    for line in lines:
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            values[key.strip()] = value.strip().strip("\"'")
    return values


def _write_settings(path: Path, values: dict[str, str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    content = [
        "# Local JobPilot adapter settings. Do not commit this file.",
        "# Process environment variables override values in this file.",
    ]
    content.extend(f"{key}={values[key]}" for key in sorted(values))
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text("\n".join(content) + "\n", encoding="utf-8")
    temporary.replace(path)
    try:
        path.chmod(0o600)
    except OSError:
        pass


def _module_available(module: str) -> bool:
    try:
        return importlib.util.find_spec(module) is not None
    except (ImportError, ModuleNotFoundError, ValueError):
        return False


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="jobpilot-adapters", description="Manage optional JobPilot collector adapters")
    parser.add_argument("--settings-file", type=Path, help="Override local settings file path")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("status", help="Show effective adapter state and installed dependencies")
    enable = sub.add_parser("enable", help="Enable an adapter in local settings")
    enable.add_argument("adapter", choices=ADAPTERS)
    enable.add_argument("--dev-opt-in", action="store_true", help="Also explicitly opt in to optional adapters in development")
    disable = sub.add_parser("disable", help="Disable an adapter in local settings")
    disable.add_argument("adapter", choices=ADAPTERS)
    sub.add_parser("doctor", help="Check optional dependencies without installing or contacting a source")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    path = args.settings_file.expanduser().resolve() if args.settings_file else local_settings_path()

    if args.command == "enable":
        values = _read_settings(path)
        env = dict(os.environ)
        env.update(values)
        current = AdapterSettings.from_env(env)
        if args.adapter != "httpx" and current.environment == "development" and not (args.dev_opt_in or current.dev_enable_optional_adapters):
            print("Refusing: in development, pass --dev-opt-in to explicitly enable optional adapters.", file=sys.stderr)
            return 2
        values[f"JOBPILOT_ADAPTER_{args.adapter.upper()}_ENABLED"] = "true"
        if args.dev_opt_in:
            values["JOBPILOT_DEV_ENABLE_OPTIONAL_ADAPTERS"] = "true"
        _write_settings(path, values)
        print(f"Saved {args.adapter}=enabled in {path}")
        print("This only changes local feature flags; it does not authorize a source or install dependencies.")
        return 0

    if args.command == "disable":
        values = _read_settings(path)
        values[f"JOBPILOT_ADAPTER_{args.adapter.upper()}_ENABLED"] = "false"
        _write_settings(path, values)
        print(f"Saved {args.adapter}=disabled in {path}")
        return 0

    # For status/doctor, use the same file as config.py, then overlay real environment.
    file_values = _read_settings(path)
    env = dict(file_values)
    env.update(os.environ)
    cfg = AdapterSettings.from_env(env)
    if args.command == "status":
        for adapter in ADAPTERS:
            dependency = OPTIONAL_MODULES.get(adapter)
            installed = _module_available(dependency) if dependency else _module_available("httpx")
            print(f"{adapter:12} enabled={str(cfg.is_enabled(adapter)).lower():5} dependency={'installed' if installed else 'missing'}")
        print(f"settings: {path}")
        return 0

    failures = 0
    for adapter, module in OPTIONAL_MODULES.items():
        installed = _module_available(module)
        print(f"{adapter:12} {'OK' if installed else 'MISSING'} ({module})")
        if not installed:
            failures += 1
    if not cfg.cloakbrowser_cdp_url:
        print("cloakbrowser: CDP URL not configured (JOBPILOT_CLOAKBROWSER_CDP_URL)")
        failures += 1
    print("Doctor checks installed Python modules and local configuration only; it does not contact a job source.")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
