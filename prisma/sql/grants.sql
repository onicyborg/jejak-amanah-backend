-- Izin user aplikasi jejak_app (NFR-SEC-11, FR-AUD-003).
-- Default: SELECT, INSERT, UPDATE saja. Tidak ada DELETE/TRUNCATE di tabel mana pun;
-- tabel non-keuangan yang benar-benar butuh DELETE diberi izin eksplisit di migrasinya.
-- Jalankan ulang file ini di setiap migrasi yang menambah tabel.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jejak_app') THEN
    RAISE EXCEPTION 'Role jejak_app belum ada. Jalankan scripts/db-setup.sh dulu.';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO jejak_app;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO jejak_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO jejak_app;
REVOKE DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public FROM jejak_app;

-- Tabel append-only: hanya INSERT dan SELECT.
REVOKE UPDATE ON audit_logs FROM jejak_app;
DO $$
BEGIN
  IF to_regclass('public.box_histories') IS NOT NULL THEN
    REVOKE UPDATE ON box_histories FROM jejak_app;
  END IF;
  IF to_regclass('public.batch_custody_events') IS NOT NULL THEN
    REVOKE UPDATE ON cash_cycle_custody_events, batch_custody_events FROM jejak_app;
  END IF;
END
$$;

