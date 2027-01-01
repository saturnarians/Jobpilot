# Backup runner (docs/operations/backups.md): restic (encrypted, deduplicated, open source) plus the database's own
# tools for a consistent online copy: pg_dump for PostgreSQL (from the same major version as the server), sqlite3
# for an install still on SQLite. restic comes from its official image, pinned.
FROM restic/restic:0.20.0 AS restic

FROM postgres:18-alpine
COPY --from=restic /usr/bin/restic /usr/bin/restic
RUN apk add --no-cache sqlite tzdata ca-certificates \
  && mkdir -p /cache /staging \
  && chown 1000:1000 /cache /staging
COPY backup.sh /usr/local/bin/backup.sh
RUN chmod 0755 /usr/local/bin/backup.sh
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/backup.sh"]
CMD ["loop"]
