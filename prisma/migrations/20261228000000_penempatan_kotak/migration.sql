-- Kotak vs penempatan (keputusan owner 2026-12-23): kotak bisa di gudang, ditarik, dan dipindah.
-- Data lama dipindahkan dulu, baru kolom lama dihapus. Turun (manual): kembalikan pic_name/pic_phone dari
-- penempatan aktif, data_status = 'DRAFT', ganti nama STORED -> WITHDRAWN, hapus box_placements.

-- 1. Status: "ditarik" kini berarti "di gudang".
ALTER TYPE "box_status" RENAME VALUE 'WITHDRAWN' TO 'STORED';
ALTER TABLE "boxes" ALTER COLUMN "status" SET DEFAULT 'STORED';

ALTER TYPE "box_change_type" ADD VALUE 'PLACED';
ALTER TYPE "box_change_type" ADD VALUE 'REMOVED';

-- 2. Tabel penempatan.
CREATE TABLE "box_placements" (
    "id" UUID NOT NULL,
    "box_id" UUID NOT NULL,
    "area_id" UUID NOT NULL,
    "place_name" VARCHAR(150) NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "geog" geography(Point,4326),
    "gps_accuracy_m" REAL,
    "address" TEXT,
    "address_source" "address_source" NOT NULL DEFAULT 'MANUAL',
    "google_place_id" VARCHAR(255),
    "village" VARCHAR(100),
    "district" VARCHAR(100),
    "city" VARCHAR(100),
    "landmark" TEXT,
    "contact_name" VARCHAR(120),
    "contact_phone" VARCHAR(20),
    "duplicate_override_reason" TEXT,
    "placed_at" TIMESTAMPTZ NOT NULL,
    "placed_by" UUID NOT NULL,
    "removed_at" TIMESTAMPTZ,
    "removed_by" UUID,
    "removed_reason" TEXT,
    "removed_pickup_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "box_placements_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "box_placements_removed_consistent"
      CHECK ((removed_at IS NULL) = (removed_by IS NULL) AND (removed_at IS NULL OR removed_reason IS NOT NULL))
);
CREATE INDEX "box_placements_box_id_placed_at_idx" ON "box_placements"("box_id", "placed_at");
CREATE INDEX "box_placements_area_id_idx" ON "box_placements"("area_id");
-- Satu kotak paling banyak satu penempatan aktif.
CREATE UNIQUE INDEX "box_placements_one_active" ON "box_placements"("box_id") WHERE removed_at IS NULL;
CREATE TRIGGER box_placements_set_geog BEFORE INSERT OR UPDATE OF lat, lng ON box_placements
  FOR EACH ROW EXECUTE FUNCTION set_geog();
CREATE INDEX box_placements_geog_gix ON box_placements USING GIST (geog);

ALTER TABLE "boxes" ADD COLUMN "contact_name" VARCHAR(120),
  ADD COLUMN "contact_phone" VARCHAR(20),
  ADD COLUMN "pic_user_id" UUID,
  ALTER COLUMN "place_name" DROP NOT NULL,
  ALTER COLUMN "area_id" DROP NOT NULL,
  ALTER COLUMN "lat" DROP NOT NULL,
  ALTER COLUMN "lng" DROP NOT NULL;
ALTER TABLE "box_photos" ADD COLUMN "placement_id" UUID;
ALTER TABLE "trip_pickups" ADD COLUMN "placement_id" UUID;

-- 3. Pindahkan data: setiap kotak lama = satu penempatan. PIC lama (nama + HP bebas) = kontak tempat.
UPDATE "boxes" SET contact_name = pic_name, contact_phone = pic_phone;

INSERT INTO "box_placements" (id, box_id, area_id, place_name, lat, lng, gps_accuracy_m, address,
  address_source, google_place_id, village, district, city, landmark, contact_name, contact_phone,
  duplicate_override_reason, placed_at, placed_by, removed_at, removed_by, removed_reason, created_at)
SELECT uuidv7(), b.id, b.area_id, b.place_name, b.lat, b.lng, b.gps_accuracy_m, b.address,
  b.address_source, b.google_place_id, b.village, b.district, b.city, b.landmark, b.pic_name, b.pic_phone,
  b.duplicate_override_reason,
  COALESCE(b.installed_at::timestamp AT TIME ZONE 'Asia/Jakarta', b.created_at), b.created_by,
  CASE WHEN b.status = 'ACTIVE' THEN NULL ELSE b.updated_at END,
  CASE WHEN b.status = 'ACTIVE' THEN NULL ELSE b.created_by END,
  CASE WHEN b.status = 'ACTIVE' THEN NULL ELSE 'Data lama: kotak tidak aktif saat penempatan diperkenalkan' END,
  b.created_at
FROM "boxes" b;

UPDATE "box_photos" ph SET placement_id = p.id FROM "box_placements" p WHERE p.box_id = ph.box_id;
UPDATE "trip_pickups" tp SET placement_id = p.id FROM "box_placements" p WHERE p.box_id = tp.box_id;
-- Kotak yang tidak aktif tidak lagi punya lokasi; fotonya ikut penempatan yang sudah ditutup.
UPDATE "box_photos" ph SET is_active = false FROM "boxes" b WHERE b.id = ph.box_id AND b.status <> 'ACTIVE';
UPDATE "boxes" SET place_name = NULL, lat = NULL, lng = NULL, gps_accuracy_m = NULL, address = NULL,
  google_place_id = NULL, village = NULL, district = NULL, city = NULL, landmark = NULL,
  contact_name = NULL, contact_phone = NULL, installed_at = NULL, duplicate_override_reason = NULL
WHERE status <> 'ACTIVE';

-- 4. Kolom lama: verifikasi dihapus (keputusan owner), PIC bebas diganti akun.
ALTER TABLE "boxes" DROP CONSTRAINT "boxes_verified_by_fkey";
ALTER TABLE "boxes" DROP COLUMN "data_status", DROP COLUMN "verified_by", DROP COLUMN "verified_at",
  DROP COLUMN "pic_name", DROP COLUMN "pic_phone";
DROP TYPE "box_data_status";
-- Kotak terpasang wajib punya salinan lokasi penempatan aktifnya.
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_active_has_location"
  CHECK (status <> 'ACTIVE' OR (lat IS NOT NULL AND lng IS NOT NULL AND place_name IS NOT NULL AND area_id IS NOT NULL));

CREATE INDEX "boxes_pic_user_id_idx" ON "boxes"("pic_user_id");
CREATE INDEX "box_photos_placement_id_idx" ON "box_photos"("placement_id");
CREATE INDEX "trip_pickups_placement_id_idx" ON "trip_pickups"("placement_id");

ALTER TABLE "boxes" DROP CONSTRAINT "boxes_area_id_fkey";
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_area_id_fkey" FOREIGN KEY ("area_id") REFERENCES "areas"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_pic_user_id_fkey" FOREIGN KEY ("pic_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "box_placements" ADD CONSTRAINT "box_placements_box_id_fkey" FOREIGN KEY ("box_id") REFERENCES "boxes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "box_placements" ADD CONSTRAINT "box_placements_area_id_fkey" FOREIGN KEY ("area_id") REFERENCES "areas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "box_placements" ADD CONSTRAINT "box_placements_placed_by_fkey" FOREIGN KEY ("placed_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "box_placements" ADD CONSTRAINT "box_placements_removed_by_fkey" FOREIGN KEY ("removed_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "box_placements" ADD CONSTRAINT "box_placements_removed_pickup_id_fkey" FOREIGN KEY ("removed_pickup_id") REFERENCES "trip_pickups"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "box_photos" ADD CONSTRAINT "box_photos_placement_id_fkey" FOREIGN KEY ("placement_id") REFERENCES "box_placements"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "trip_pickups" ADD CONSTRAINT "trip_pickups_placement_id_fkey" FOREIGN KEY ("placement_id") REFERENCES "box_placements"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Izin (prisma/sql/grants.sql) untuk tabel baru.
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

