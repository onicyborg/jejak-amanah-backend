-- Fase 1: media, boxes, box_photos, box_histories (FR-BOX-001..017, SRS §12).

-- CreateEnum
CREATE TYPE "media_source" AS ENUM ('CAMERA', 'GALLERY');

-- CreateEnum
CREATE TYPE "media_purpose" AS ENUM ('BOX', 'PICKUP', 'CASH_BEFORE', 'CASH_AFTER', 'COUNTING', 'HANDOVER_GIVE', 'HANDOVER_RECEIVE', 'CASH_TRANSFER', 'BANK_SLIP', 'BANK_MUTATION', 'REPORT');

-- CreateEnum
CREATE TYPE "media_status" AS ENUM ('PENDING_UPLOAD', 'READY', 'FAILED');

-- CreateEnum
CREATE TYPE "box_status" AS ENUM ('ACTIVE', 'DAMAGED', 'LOST', 'WITHDRAWN', 'INACTIVE');

-- CreateEnum
CREATE TYPE "box_data_status" AS ENUM ('DRAFT', 'VERIFIED');

-- CreateEnum
CREATE TYPE "address_source" AS ENUM ('GOOGLE', 'MANUAL');

-- CreateEnum
CREATE TYPE "box_type" AS ENUM ('SMALL', 'MEDIUM', 'LARGE', 'OTHER');

-- CreateEnum
CREATE TYPE "box_photo_kind" AS ENUM ('POSITION', 'STOREFRONT', 'CLOSEUP', 'LANDMARK');

-- CreateEnum
CREATE TYPE "box_change_type" AS ENUM ('CREATED', 'UPDATED', 'LOCATION_CHANGED', 'STATUS_CHANGED', 'PHOTO_ADDED', 'PHOTO_REPLACED', 'VERIFIED');

-- CreateTable
CREATE TABLE "media" (
    "id" UUID NOT NULL,
    "r2_key" TEXT NOT NULL,
    "thumb_key" TEXT,
    "mime" VARCHAR(50) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "source" "media_source" NOT NULL,
    "captured_at" TIMESTAMPTZ,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "accuracy_m" REAL,
    "is_mock_location" BOOLEAN NOT NULL DEFAULT false,
    "device_id" UUID,
    "purpose" "media_purpose" NOT NULL,
    "status" "media_status" NOT NULL DEFAULT 'PENDING_UPLOAD',
    "uploaded_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "media_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "boxes" (
    "id" UUID NOT NULL,
    "code" VARCHAR(30) NOT NULL,
    "place_name" VARCHAR(150) NOT NULL,
    "area_id" UUID NOT NULL,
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
    "pic_name" VARCHAR(120),
    "pic_phone" VARCHAR(20),
    "box_type" "box_type",
    "installed_at" DATE,
    "target_interval_days" INTEGER,
    "status" "box_status" NOT NULL DEFAULT 'ACTIVE',
    "data_status" "box_data_status" NOT NULL DEFAULT 'DRAFT',
    "verified_by" UUID,
    "verified_at" TIMESTAMPTZ,
    "duplicate_override_reason" TEXT,
    "last_picked_at" TIMESTAMPTZ,
    "notes" TEXT,
    "created_by" UUID NOT NULL,
    "client_created_at" TIMESTAMPTZ,
    "server_received_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "boxes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "box_photos" (
    "id" UUID NOT NULL,
    "box_id" UUID NOT NULL,
    "kind" "box_photo_kind" NOT NULL,
    "media_id" UUID NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "box_photos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "box_histories" (
    "id" UUID NOT NULL,
    "box_id" UUID NOT NULL,
    "change_type" "box_change_type" NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "note" TEXT,
    "actor_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "box_histories_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "media_uploaded_by_created_at_idx" ON "media"("uploaded_by", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "boxes_code_key" ON "boxes"("code");

-- CreateIndex
CREATE INDEX "boxes_area_id_status_idx" ON "boxes"("area_id", "status");

-- CreateIndex
CREATE INDEX "boxes_updated_at_idx" ON "boxes"("updated_at");

-- CreateIndex
CREATE INDEX "box_photos_box_id_idx" ON "box_photos"("box_id");

-- CreateIndex
CREATE INDEX "box_histories_box_id_created_at_idx" ON "box_histories"("box_id", "created_at");

-- AddForeignKey
ALTER TABLE "media" ADD CONSTRAINT "media_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "user_devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media" ADD CONSTRAINT "media_uploaded_by_fkey" FOREIGN KEY ("uploaded_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_area_id_fkey" FOREIGN KEY ("area_id") REFERENCES "areas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_verified_by_fkey" FOREIGN KEY ("verified_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "box_photos" ADD CONSTRAINT "box_photos_box_id_fkey" FOREIGN KEY ("box_id") REFERENCES "boxes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "box_photos" ADD CONSTRAINT "box_photos_media_id_fkey" FOREIGN KEY ("media_id") REFERENCES "media"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "box_photos" ADD CONSTRAINT "box_photos_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "box_histories" ADD CONSTRAINT "box_histories_box_id_fkey" FOREIGN KEY ("box_id") REFERENCES "boxes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "box_histories" ADD CONSTRAINT "box_histories_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- PostGIS: geog diisi dari lat/lng, indeks GiST untuk cek duplikat & peta (SRS §7.4).
CREATE TRIGGER boxes_set_geog BEFORE INSERT OR UPDATE OF lat, lng ON boxes
FOR EACH ROW EXECUTE FUNCTION set_geog();
CREATE INDEX boxes_geog_gix ON boxes USING GIST (geog);

-- FR-BOX-009: tepat satu foto aktif per jenis wajib (POSITION, STOREFRONT).
CREATE UNIQUE INDEX box_photos_one_active_required
  ON box_photos (box_id, kind) WHERE is_active AND kind IN ('POSITION', 'STOREFRONT');

-- Koordinat masuk akal.
ALTER TABLE boxes ADD CONSTRAINT boxes_lat_range CHECK (lat BETWEEN -90 AND 90);
ALTER TABLE boxes ADD CONSTRAINT boxes_lng_range CHECK (lng BETWEEN -180 AND 180);
ALTER TABLE media ADD CONSTRAINT media_size_positive CHECK (size_bytes > 0);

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
END
$$;
