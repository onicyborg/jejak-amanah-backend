#!/usr/bin/env bash
# Menyiapkan Postgres lokal untuk pengembangan: role aplikasi + database dev & test.
# Pakai: PGPORT=5432 ./scripts/db-setup.sh   (default host localhost, user postgres/postgres)
set -euo pipefail
export PGHOST="${PGHOST:-localhost}" PGPORT="${PGPORT:-5432}" PGUSER="${PGUSER:-postgres}" PGPASSWORD="${PGPASSWORD:-postgres}"
APP_PASSWORD="${APP_DB_PASSWORD:-jejak_app}"

psql -v ON_ERROR_STOP=1 -d postgres <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jejak_app') THEN
    CREATE ROLE jejak_app LOGIN PASSWORD '${APP_PASSWORD}';
  END IF;
END
\$\$;
SQL

for db in jejak_amanah jejak_amanah_test; do
  if ! psql -tAc "SELECT 1 FROM pg_database WHERE datname = '${db}'" -d postgres | grep -q 1; then
    createdb "${db}"
    echo "Database ${db} dibuat."
  fi
  psql -v ON_ERROR_STOP=1 -d "${db}" -c "GRANT CONNECT ON DATABASE ${db} TO jejak_app;" >/dev/null
done
echo "Selesai. Lanjutkan: pnpm db:migrate && pnpm db:seed"
