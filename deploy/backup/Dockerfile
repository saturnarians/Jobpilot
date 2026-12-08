# Backup runner (docs/operations/backups.md): restic (encrypted, deduplicated, open source) + sqlite3 for a
# consistent online copy of the database.
FROM restic/restic:0.19.1
RUN apk add --no-cache sqlite tzdata \
  && mkdir -p /cache /staging \
  && chown 1000:1000 /cache /staging
COPY backup.sh /usr/local/bin/backup.sh
RUN chmod 0755 /usr/local/bin/backup.sh
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/backup.sh"]
CMD ["loop"]
