#!/usr/bin/env bash
# NFR-REL-02: backup harian PostgreSQL, terenkripsi. Hasil: $BACKUP_DIR/jejak-YYYYmmdd-HHMM.dump.enc
# Pakai: DATABASE_URL_BACKUP=postgres://… BACKUP_PASSPHRASE=… BACKUP_DIR=/var/backups/jejak ./scripts/backup.sh
# Kirim file ke bucket backup terpisah setelahnya (mis. rclone copy), retensi 30 harian + 12 bulanan diatur di bucket.
set -euo pipefail
: "${DATABASE_URL_BACKUP:?isi DATABASE_URL_BACKUP (user pemilik/postgres)}" "${BACKUP_PASSPHRASE:?isi BACKUP_PASSPHRASE}"
dir="${BACKUP_DIR:-./backups}"; mkdir -p "$dir"; umask 077
out="$dir/jejak-$(date -u +%Y%m%d-%H%M).dump.enc"
pg_dump --format=custom --no-owner --dbname="$DATABASE_URL_BACKUP" \
  | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE -out "$out"
sha256sum "$out" > "$out.sha256"
echo "Backup selesai: $out ($(du -h "$out" | cut -f1))"
