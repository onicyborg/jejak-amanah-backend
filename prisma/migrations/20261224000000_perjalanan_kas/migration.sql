-- CreateEnum
CREATE TYPE "trip_status" AS ENUM ('IN_PROGRESS', 'AWAITING_CONFIRM', 'IN_CASH', 'COUNTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "before_photo_skip_reason" AS ENUM ('CASH_EMPTY');

-- CreateEnum
CREATE TYPE "trip_confirmation" AS ENUM ('PENDING', 'CONFIRMED', 'DISPUTED', 'NO_RESPONSE');

-- CreateEnum
CREATE TYPE "pickup_condition" AS ENUM ('NORMAL', 'EMPTY', 'DAMAGED', 'LOST', 'PLACE_CLOSED', 'RELOCATED');

-- CreateEnum
CREATE TYPE "cash_cycle_status" AS ENUM ('OPEN', 'COUNTED', 'MERGED');

-- CreateEnum
CREATE TYPE "cash_cycle_event" AS ENUM ('OPENED', 'TRANSFER_REQUESTED', 'TRANSFERRED', 'TRANSFER_REJECTED', 'MERGED', 'COUNTED');

-- CreateEnum
CREATE TYPE "batch_status" AS ENUM ('HELD', 'IN_HANDOVER', 'DEPOSITED', 'VERIFIED');

-- CreateEnum
CREATE TYPE "batch_event" AS ENUM ('CREATED', 'HANDOVER_ACCEPTED', 'BANK_DEPOSITED', 'BANK_VERIFIED', 'BANK_REVISION');

-- CreateEnum
CREATE TYPE "alert_severity" AS ENUM ('LOW', 'MEDIUM', 'HIGH');

-- CreateEnum
CREATE TYPE "alert_status" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');

-- CreateTable
CREATE TABLE "teams" (
    "id" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "default_cash_keeper_id" UUID,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ,

    CONSTRAINT "teams_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "team_members" (
    "id" UUID NOT NULL,
    "team_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "is_default_trip_holder" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "team_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trips" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "team_id" UUID,
    "trip_holder_id" UUID NOT NULL,
    "cash_keeper_id" UUID NOT NULL,
    "cash_cycle_id" UUID,
    "cash_keeper_confirmed_at" TIMESTAMPTZ,
    "status" "trip_status" NOT NULL DEFAULT 'IN_PROGRESS',
    "started_at" TIMESTAMPTZ NOT NULL,
    "start_lat" DOUBLE PRECISION,
    "start_lng" DOUBLE PRECISION,
    "ended_at" TIMESTAMPTZ,
    "end_lat" DOUBLE PRECISION,
    "end_lng" DOUBLE PRECISION,
    "before_photo_media_id" UUID,
    "before_photo_skipped_reason" "before_photo_skip_reason",
    "before_photo_missing_flag" BOOLEAN NOT NULL DEFAULT false,
    "after_photo_media_id" UUID,
    "pickup_count" INTEGER NOT NULL DEFAULT 0,
    "cancelled_reason" TEXT,
    "client_created_at" TIMESTAMPTZ,
    "server_received_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trips_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trip_members" (
    "id" UUID NOT NULL,
    "trip_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "confirmation" "trip_confirmation" NOT NULL DEFAULT 'PENDING',
    "confirmation_note" TEXT,
    "confirmed_at" TIMESTAMPTZ,

    CONSTRAINT "trip_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trip_pickups" (
    "id" UUID NOT NULL,
    "trip_id" UUID NOT NULL,
    "box_id" UUID NOT NULL,
    "picked_at" TIMESTAMPTZ NOT NULL,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "accuracy_m" REAL,
    "distance_m" REAL,
    "is_distance_flagged" BOOLEAN NOT NULL DEFAULT false,
    "is_mock_location" BOOLEAN NOT NULL DEFAULT false,
    "condition" "pickup_condition" NOT NULL DEFAULT 'NORMAL',
    "photo_media_id" UUID,
    "note" TEXT,
    "deleted_at" TIMESTAMPTZ,
    "deleted_reason" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_pickups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cash_cycles" (
    "id" UUID NOT NULL,
    "holder_id" UUID NOT NULL,
    "status" "cash_cycle_status" NOT NULL DEFAULT 'OPEN',
    "opened_at" TIMESTAMPTZ NOT NULL,
    "first_trip_at" TIMESTAMPTZ,
    "counted_at" TIMESTAMPTZ,
    "merged_into_id" UUID,
    "batch_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cash_cycles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cash_cycle_custody_events" (
    "id" UUID NOT NULL,
    "cash_cycle_id" UUID NOT NULL,
    "event" "cash_cycle_event" NOT NULL,
    "from_user_id" UUID,
    "to_user_id" UUID,
    "photo_media_id" UUID,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "note" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cash_cycle_custody_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "batches" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "cash_cycle_id" UUID NOT NULL,
    "counted_amount" BIGINT NOT NULL,
    "current_amount" BIGINT NOT NULL,
    "denominations" JSONB,
    "box_count" INTEGER NOT NULL,
    "avg_per_box" BIGINT,
    "counting_photo_media_id" UUID NOT NULL,
    "counted_by" UUID NOT NULL,
    "witness_id" UUID,
    "witness_verified_at" TIMESTAMPTZ,
    "counted_at" TIMESTAMPTZ NOT NULL,
    "holder_id" UUID NOT NULL,
    "holder_since" TIMESTAMPTZ NOT NULL,
    "status" "batch_status" NOT NULL DEFAULT 'HELD',
    "has_discrepancy" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "batch_trips" (
    "id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "trip_id" UUID NOT NULL,

    CONSTRAINT "batch_trips_pkey" PRIMARY KEY ("batch_id","trip_id")
);

-- CreateTable
CREATE TABLE "batch_custody_events" (
    "id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "event" "batch_event" NOT NULL,
    "from_user_id" UUID,
    "to_user_id" UUID,
    "amount_before" BIGINT,
    "amount_after" BIGINT,
    "handover_id" UUID,
    "bank_deposit_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "batch_custody_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alerts" (
    "id" UUID NOT NULL,
    "rule_code" VARCHAR(10) NOT NULL,
    "severity" "alert_severity" NOT NULL,
    "entity_type" VARCHAR(40) NOT NULL,
    "entity_id" UUID NOT NULL,
    "subject_user_id" UUID,
    "message" TEXT NOT NULL,
    "data" JSONB,
    "status" "alert_status" NOT NULL DEFAULT 'OPEN',
    "acknowledged_by" UUID,
    "acknowledged_note" TEXT,
    "resolved_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "type" VARCHAR(40) NOT NULL,
    "title" VARCHAR(150) NOT NULL,
    "body" TEXT,
    "deep_link" TEXT,
    "data" JSONB,
    "read_at" TIMESTAMPTZ,
    "sent_at" TIMESTAMPTZ,
    "fcm_message_id" VARCHAR(200),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "team_members_team_id_user_id_key" ON "team_members"("team_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "trips_code_key" ON "trips"("code");

-- CreateIndex
CREATE INDEX "trips_trip_holder_id_status_idx" ON "trips"("trip_holder_id", "status");

-- CreateIndex
CREATE INDEX "trips_cash_cycle_id_idx" ON "trips"("cash_cycle_id");

-- CreateIndex
CREATE INDEX "trips_updated_at_idx" ON "trips"("updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "trip_members_trip_id_user_id_key" ON "trip_members"("trip_id", "user_id");

-- CreateIndex
CREATE INDEX "trip_pickups_box_id_picked_at_idx" ON "trip_pickups"("box_id", "picked_at");

-- CreateIndex
CREATE INDEX "trip_pickups_trip_id_idx" ON "trip_pickups"("trip_id");

-- CreateIndex
CREATE INDEX "cash_cycles_holder_id_status_idx" ON "cash_cycles"("holder_id", "status");

-- CreateIndex
CREATE INDEX "cash_cycle_custody_events_cash_cycle_id_created_at_idx" ON "cash_cycle_custody_events"("cash_cycle_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "batches_code_key" ON "batches"("code");

-- CreateIndex
CREATE UNIQUE INDEX "batches_cash_cycle_id_key" ON "batches"("cash_cycle_id");

-- CreateIndex
CREATE INDEX "batches_holder_id_status_idx" ON "batches"("holder_id", "status");

-- CreateIndex
CREATE INDEX "batches_counted_at_idx" ON "batches"("counted_at");

-- CreateIndex
CREATE UNIQUE INDEX "batch_trips_id_key" ON "batch_trips"("id");

-- CreateIndex
CREATE UNIQUE INDEX "batch_trips_trip_id_key" ON "batch_trips"("trip_id");

-- CreateIndex
CREATE INDEX "batch_custody_events_batch_id_created_at_idx" ON "batch_custody_events"("batch_id", "created_at");

-- CreateIndex
CREATE INDEX "alerts_status_severity_idx" ON "alerts"("status", "severity");

-- CreateIndex
CREATE INDEX "alerts_rule_code_entity_type_entity_id_idx" ON "alerts"("rule_code", "entity_type", "entity_id");

-- CreateIndex
CREATE INDEX "notifications_user_id_read_at_idx" ON "notifications"("user_id", "read_at");

-- CreateIndex
CREATE INDEX "notifications_user_id_created_at_idx" ON "notifications"("user_id", "created_at");

-- AddForeignKey
ALTER TABLE "teams" ADD CONSTRAINT "teams_default_cash_keeper_id_fkey" FOREIGN KEY ("default_cash_keeper_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "trips_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "trips_trip_holder_id_fkey" FOREIGN KEY ("trip_holder_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "trips_cash_keeper_id_fkey" FOREIGN KEY ("cash_keeper_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "trips_cash_cycle_id_fkey" FOREIGN KEY ("cash_cycle_id") REFERENCES "cash_cycles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "trips_before_photo_media_id_fkey" FOREIGN KEY ("before_photo_media_id") REFERENCES "media"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "trips_after_photo_media_id_fkey" FOREIGN KEY ("after_photo_media_id") REFERENCES "media"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_members" ADD CONSTRAINT "trip_members_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_members" ADD CONSTRAINT "trip_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_pickups" ADD CONSTRAINT "trip_pickups_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_pickups" ADD CONSTRAINT "trip_pickups_box_id_fkey" FOREIGN KEY ("box_id") REFERENCES "boxes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_pickups" ADD CONSTRAINT "trip_pickups_photo_media_id_fkey" FOREIGN KEY ("photo_media_id") REFERENCES "media"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_cycles" ADD CONSTRAINT "cash_cycles_holder_id_fkey" FOREIGN KEY ("holder_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_cycles" ADD CONSTRAINT "cash_cycles_merged_into_id_fkey" FOREIGN KEY ("merged_into_id") REFERENCES "cash_cycles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_cycle_custody_events" ADD CONSTRAINT "cash_cycle_custody_events_cash_cycle_id_fkey" FOREIGN KEY ("cash_cycle_id") REFERENCES "cash_cycles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_cycle_custody_events" ADD CONSTRAINT "cash_cycle_custody_events_from_user_id_fkey" FOREIGN KEY ("from_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_cycle_custody_events" ADD CONSTRAINT "cash_cycle_custody_events_to_user_id_fkey" FOREIGN KEY ("to_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_cycle_custody_events" ADD CONSTRAINT "cash_cycle_custody_events_photo_media_id_fkey" FOREIGN KEY ("photo_media_id") REFERENCES "media"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batches" ADD CONSTRAINT "batches_cash_cycle_id_fkey" FOREIGN KEY ("cash_cycle_id") REFERENCES "cash_cycles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batches" ADD CONSTRAINT "batches_counting_photo_media_id_fkey" FOREIGN KEY ("counting_photo_media_id") REFERENCES "media"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batches" ADD CONSTRAINT "batches_counted_by_fkey" FOREIGN KEY ("counted_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batches" ADD CONSTRAINT "batches_witness_id_fkey" FOREIGN KEY ("witness_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batches" ADD CONSTRAINT "batches_holder_id_fkey" FOREIGN KEY ("holder_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batch_trips" ADD CONSTRAINT "batch_trips_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batch_trips" ADD CONSTRAINT "batch_trips_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batch_custody_events" ADD CONSTRAINT "batch_custody_events_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batch_custody_events" ADD CONSTRAINT "batch_custody_events_from_user_id_fkey" FOREIGN KEY ("from_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batch_custody_events" ADD CONSTRAINT "batch_custody_events_to_user_id_fkey" FOREIGN KEY ("to_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_subject_user_id_fkey" FOREIGN KEY ("subject_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_acknowledged_by_fkey" FOREIGN KEY ("acknowledged_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------
-- SQL tambahan Fase 2a (tidak bisa ditulis di Prisma)
-- ---------------------------------------------------------------------

-- BR-08: satu perjalanan IN_PROGRESS per pemegang dana perjalanan.
CREATE UNIQUE INDEX trips_one_active_per_holder
  ON trips (trip_holder_id) WHERE status = 'IN_PROGRESS';

-- BR-07: satu kotak sekali per perjalanan (pengambilan yang belum dihapus).
CREATE UNIQUE INDEX trip_pickups_trip_box_active
  ON trip_pickups (trip_id, box_id) WHERE deleted_at IS NULL;

-- BR-03: maksimal satu siklus kas OPEN per pemegang.
CREATE UNIQUE INDEX cash_cycles_one_open_per_holder
  ON cash_cycles (holder_id) WHERE status = 'OPEN';

-- FR-ALR-003: peringatan sama untuk entitas sama tidak ganda selama OPEN.
CREATE UNIQUE INDEX alerts_one_open_per_entity
  ON alerts (rule_code, entity_type, entity_id) WHERE status = 'OPEN';

-- Satu tim punya maksimal satu pemegang dana default.
CREATE UNIQUE INDEX team_members_one_default_holder
  ON team_members (team_id) WHERE is_default_trip_holder;

-- BR-10: nominal bersih > 0. current_amount boleh 0 (selisih), tidak negatif.
ALTER TABLE batches ADD CONSTRAINT batches_counted_positive CHECK (counted_amount > 0);
ALTER TABLE batches ADD CONSTRAINT batches_current_nonneg CHECK (current_amount >= 0);
ALTER TABLE batches ADD CONSTRAINT batches_box_count_nonneg CHECK (box_count >= 0);

-- BR-05: perjalanan punya foto sebelum ATAU alasan dilewati ATAU tanda foto hilang (offline).
ALTER TABLE trips ADD CONSTRAINT trips_before_photo_state CHECK (
  before_photo_media_id IS NOT NULL OR before_photo_skipped_reason IS NOT NULL OR before_photo_missing_flag
);
-- BR-06: status setelah selesai wajib punya foto sesudah.
ALTER TABLE trips ADD CONSTRAINT trips_after_photo_when_finished CHECK (
  status IN ('IN_PROGRESS', 'CANCELLED') OR after_photo_media_id IS NOT NULL
);
ALTER TABLE trips ADD CONSTRAINT trips_pickup_count_nonneg CHECK (pickup_count >= 0);

-- FK yang ditunda: cash_cycles.batch_id (balikan dari batches.cash_cycle_id).
ALTER TABLE cash_cycles ADD CONSTRAINT cash_cycles_batch_id_fkey
  FOREIGN KEY (batch_id) REFERENCES batches(id) ON DELETE RESTRICT ON UPDATE CASCADE;

-- Izin user aplikasi (NFR-SEC-11): tabel baru ikut aturan default (SELECT, INSERT, UPDATE).
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO jejak_app;
REVOKE DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public FROM jejak_app;
-- Ledger append-only (BR-02, FR-CASH-004): hanya INSERT dan SELECT.
REVOKE UPDATE ON audit_logs, box_histories, cash_cycle_custody_events, batch_custody_events FROM jejak_app;
-- Keanggotaan tim bukan data keuangan: anggota yang keluar boleh dihapus (riwayat ada di audit TEAM_UPDATED).
GRANT DELETE ON team_members TO jejak_app;
