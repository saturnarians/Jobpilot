# ClamAV for CV uploads (docs/operations/virus-scanning.md): the official image, with two settings changed.
# The official image already updates signatures (freshclam) and has a ping/pong healthcheck.
FROM clamav/clamav:1.5

# - ConcurrentDatabaseReload no: during the daily signature reload, clamd keeps ONE copy of the database in memory
#   instead of two (~1 GB less at peak). Trade-off: scans wait for the reload to finish (usually under a minute).
# - Stream limits: CVs are at most 5 MB (packages/storage/src/cv-storage.ts), so refuse anything over 10 MB.
RUN set -eu; conf=/etc/clamav/clamd.conf; \
    for setting in "ConcurrentDatabaseReload no" "StreamMaxLength 10M" "MaxFileSize 10M" "MaxScanSize 40M"; do \
      key="${setting%% *}"; \
      sed -i "/^#\{0,1\}[[:space:]]*${key}[[:space:]]/d" "$conf"; \
      echo "$setting" >> "$conf"; \
    done; \
    grep -q '^ConcurrentDatabaseReload no$' "$conf"; grep -q '^StreamMaxLength 10M$' "$conf"; \
    grep -Eq '^TCPSocket[[:space:]]+3310' "$conf"
