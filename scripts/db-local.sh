#!/bin/sh
# Local PostgreSQL + pgvector for development (docs/operations/postgres.md#local-development).
# Uses podman (Fedora's default) or docker, whichever is installed. Data survives restarts in the jobpilot-pg volume.
#   pnpm db:up      start (and create on first run)
#   pnpm db:down    stop; the data stays
#   pnpm db:reset   stop and delete the data
set -eu
ENGINE=$(command -v podman || command -v docker || true)
[ -n "$ENGINE" ] || { echo "Install podman (sudo dnf install podman) or docker first." >&2; exit 1; }
NAME=jobpilot-pg
IMAGE=docker.io/pgvector/pgvector:0.8.2-pg18-trixie
case "${1:-up}" in
  up)
    if ! "$ENGINE" container exists "$NAME" 2>/dev/null && ! "$ENGINE" inspect "$NAME" >/dev/null 2>&1; then
      "$ENGINE" run -d --name "$NAME" -p 127.0.0.1:5432:5432 \
        -e POSTGRES_USER=jobpilot -e POSTGRES_PASSWORD=jobpilot_local_only -e POSTGRES_DB=jobpilot \
        -v jobpilot-pg:/var/lib/postgresql "$IMAGE" >/dev/null
    else
      "$ENGINE" start "$NAME" >/dev/null
    fi
    i=0; until "$ENGINE" exec "$NAME" pg_isready -U jobpilot -d jobpilot >/dev/null 2>&1; do
      i=$((i + 1)); [ "$i" -lt 60 ] || { echo "PostgreSQL did not start; see: $ENGINE logs $NAME" >&2; exit 1; }; sleep 1
    done
    echo "PostgreSQL is ready. Put this in .env:"
    echo "  DATABASE_URL=postgres://jobpilot:jobpilot_local_only@127.0.0.1:5432/jobpilot"
    echo "For tests: JOBPILOT_TEST_POSTGRES=postgres://jobpilot:jobpilot_local_only@127.0.0.1:5432/postgres" ;;
  down) "$ENGINE" stop "$NAME" >/dev/null && echo "Stopped; data kept." ;;
  reset) "$ENGINE" rm -f "$NAME" >/dev/null 2>&1 || true; "$ENGINE" volume rm -f jobpilot-pg >/dev/null 2>&1 || true; echo "Deleted the local database." ;;
  *) echo "Usage: $0 up|down|reset" >&2; exit 2 ;;
esac
