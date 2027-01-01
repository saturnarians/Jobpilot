"""One connection type for the collector on SQLite or PostgreSQL (docs/operations/postgres.md).

The collector's SQL is written once, with `?` placeholders, as for sqlite3. On PostgreSQL (psycopg 3) placeholders
become `%s`, rows can be read by name or position (row["id"], row[0]), and `with connection:` is one transaction,
as with sqlite3 (psycopg's own `with` would close the connection). The API owns the schema on both.

Which database, as in the API (packages/persistence/src/open-database.ts): DATABASE_URL → PostgreSQL, unless
JOBPILOT_DATABASE=sqlite; otherwise JOBPILOT_DB_PATH.
"""
from __future__ import annotations

import os
import re
import sqlite3
from typing import Any, Iterable, Sequence

try:  # Only needed with PostgreSQL.
    import psycopg
except ImportError:  # pragma: no cover - reported when PostgreSQL is chosen
    psycopg = None  # type: ignore[assignment]

# Errors callers may catch whichever database answers ("the table is not there yet", a locked database, …).
DatabaseError: tuple[type[BaseException], ...] = (sqlite3.DatabaseError,) + ((psycopg.Error,) if psycopg else ())

_QUOTED_OR_MARK = re.compile(r"'(?:[^']|'')*'|\?|%")


def to_pyformat(sql: str) -> str:
    """`?` → `%s` and a literal `%` → `%%`, outside quoted strings."""
    return _QUOTED_OR_MARK.sub(lambda m: "%s" if m.group(0) == "?" else "%%" if m.group(0) == "%" else m.group(0), sql)


class Row(dict):
    """A row by name (row["id"]) or position (row[0]), like sqlite3.Row."""

    def __getitem__(self, key: Any) -> Any:
        if isinstance(key, int):
            return list(self.values())[key]
        return super().__getitem__(key)

    def keys(self):  # type: ignore[override]
        return list(super().keys())


def _row_factory(cursor: Any):
    names = [column.name for column in cursor.description] if cursor.description else []
    return lambda values: Row(zip(names, values))


class _Cursor:
    def __init__(self, cursor: Any):
        self._cursor = cursor
        self.rowcount = cursor.rowcount

    def fetchone(self) -> Row | None:
        return self._cursor.fetchone() if self._cursor.description else None

    def fetchall(self) -> list[Row]:
        return self._cursor.fetchall() if self._cursor.description else []

    def __iter__(self):
        return iter(self.fetchall())


class PostgresConnection:
    dialect = "postgres"

    def __init__(self, url: str):
        if psycopg is None:
            raise RuntimeError("PostgreSQL needs psycopg: pip install 'psycopg[binary]>=3.2'.")
        self._connection = psycopg.connect(url, row_factory=_row_factory, connect_timeout=10)
        self._depth = 0

    def execute(self, sql: str, parameters: Sequence[Any] = ()) -> _Cursor:
        cursor = self._connection.cursor()
        cursor.execute(to_pyformat(sql), tuple(parameters))
        return _Cursor(cursor)

    def executemany(self, sql: str, rows: Iterable[Sequence[Any]]) -> None:
        with self._connection.cursor() as cursor:
            cursor.executemany(to_pyformat(sql), [tuple(row) for row in rows])

    def commit(self) -> None:
        self._connection.commit()

    def rollback(self) -> None:
        self._connection.rollback()

    def close(self) -> None:
        self._connection.close()

    def __enter__(self) -> "PostgresConnection":
        self._depth += 1
        return self

    def __exit__(self, kind, value, traceback) -> None:
        # Like sqlite3: commit on success, roll back on error, keep the connection open.
        self._depth -= 1
        if self._depth == 0:
            if kind is None:
                self.commit()
            else:
                self.rollback()


def database_url(env: dict[str, str] | None = None) -> str | None:
    """The PostgreSQL URL to use, or None for SQLite (same rules as the API)."""
    env = dict(os.environ) if env is None else env
    choice = env.get("JOBPILOT_DATABASE", "").strip().lower()
    if choice == "sqlite":
        return None
    url = env.get("DATABASE_URL", "").strip()
    if choice == "postgres" and not url:
        raise RuntimeError("JOBPILOT_DATABASE=postgres needs DATABASE_URL.")
    return url or None


def table_exists(connection: Any, name: str) -> bool:
    if getattr(connection, "dialect", "sqlite") == "postgres":
        return connection.execute("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?", (name,)).fetchone() is not None
    return connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None
