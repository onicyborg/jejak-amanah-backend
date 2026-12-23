-- Anggota tim yang keluar ditandai deleted_at, bukan dihapus (C-10). Izin DELETE dicabut lagi.
ALTER TABLE "team_members" ADD COLUMN "deleted_at" TIMESTAMPTZ;
REVOKE DELETE ON team_members FROM jejak_app;

-- Pemegang default hanya dihitung dari anggota aktif.
DROP INDEX team_members_one_default_holder;
CREATE UNIQUE INDEX team_members_one_default_holder
  ON team_members (team_id) WHERE is_default_trip_holder AND deleted_at IS NULL;
