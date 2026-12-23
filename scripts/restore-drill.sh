#!/usr/bin/env bash
# NFR-REL-02 uji restore bulanan: pulihkan file backup ke database BARU, lalu bandingkan jumlah baris dan total uang
# dengan database sumber. Tidak menyentuh database sumber.
# Pakai: SOURCE_URL=postgres://…/jejak_amanah TARGET_ADMIN_URL=postgres://…/postgres BACKUP_PASSPHRASE=… \
#        ./scripts/restore-drill.sh backups/jejak-….dump.enc
set -euo pipefail
file="${1:?berikan path file backup .dump.enc}"
: "${SOURCE_URL:?}" "${TARGET_ADMIN_URL:?}" "${BACKUP_PASSPHRASE:?}"
[ -f "$file.sha256" ] && sha256sum -c --quiet "$file.sha256"
db="jejak_restore_$(date -u +%Y%m%d%H%M%S)"
target="${TARGET_ADMIN_URL%/*}/$db"
start=$(date +%s)
psql -q "$TARGET_ADMIN_URL" -c "CREATE DATABASE $db"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -in "$file" \
  | pg_restore --no-owner --exit-on-error --dbname="$target"
echo "Restore ke $db selesai dalam $(( $(date +%s) - start )) detik."
q="SELECT 'boxes', count(*)::text FROM boxes UNION ALL SELECT 'trips', count(*)::text FROM trips
   UNION ALL SELECT 'batches', count(*)::text FROM batches UNION ALL SELECT 'handovers', count(*)::text FROM handovers
   UNION ALL SELECT 'bank_deposits', count(*)::text FROM bank_deposits UNION ALL SELECT 'audit_logs', count(*)::text FROM audit_logs
   UNION ALL SELECT 'batch_custody_events', count(*)::text FROM batch_custody_events
   UNION ALL SELECT 'total_counted', coalesce(sum(counted_amount),0)::text FROM batches
   UNION ALL SELECT 'total_current', coalesce(sum(current_amount),0)::text FROM batches"
if diff <(psql -At "$SOURCE_URL" -c "$q") <(psql -At "$target" -c "$q"); then
  echo "COCOK: jumlah baris dan total uang sama dengan sumber."
  psql -At "$target" -c "$q" | sed 's/|/: /'
else
  echo "BEDA: lihat selisih di atas. Database $db dibiarkan untuk diperiksa."; exit 1
fi
echo "Hapus database uji bila sudah selesai: DROP DATABASE $db;"
