-- CreateEnum
CREATE TYPE "handover_status" AS ENUM ('PENDING', 'ACCEPTED', 'ACCEPTED_WITH_DISCREPANCY', 'REJECTED', 'CANCELLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "bank_deposit_status" AS ENUM ('PENDING_VERIFICATION', 'VERIFIED', 'NEEDS_REVISION');

-- AlterEnum
ALTER TYPE "media_source" ADD VALUE 'SYSTEM';

-- AlterEnum: PDF tanda terima serah terima (FR-HO-010)
ALTER TYPE "media_purpose" ADD VALUE 'RECEIPT';

-- CreateTable
CREATE TABLE "bank_accounts" (
    "id" UUID NOT NULL,
    "bank_name" VARCHAR(50) NOT NULL,
    "account_number" VARCHAR(30) NOT NULL,
    "account_holder" VARCHAR(120) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bank_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "handovers" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "giver_id" UUID NOT NULL,
    "receiver_id" UUID NOT NULL,
    "status" "handover_status" NOT NULL DEFAULT 'PENDING',
    "total_amount" BIGINT NOT NULL,
    "received_total_amount" BIGINT,
    "give_photo_media_id" UUID NOT NULL,
    "give_lat" DOUBLE PRECISION,
    "give_lng" DOUBLE PRECISION,
    "give_accuracy_m" REAL,
    "give_is_mock" BOOLEAN NOT NULL DEFAULT false,
    "given_at" TIMESTAMPTZ NOT NULL,
    "giver_totp_verified_at" TIMESTAMPTZ NOT NULL,
    "receive_photo_media_id" UUID,
    "receive_lat" DOUBLE PRECISION,
    "receive_lng" DOUBLE PRECISION,
    "receive_accuracy_m" REAL,
    "receive_is_mock" BOOLEAN,
    "responded_at" TIMESTAMPTZ,
    "receiver_totp_verified_at" TIMESTAMPTZ,
    "giver_receiver_distance_m" REAL,
    "is_distance_flagged" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "receipt_media_id" UUID,
    "receipt_sha256" CHAR(64),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "handovers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "handover_items" (
    "id" UUID NOT NULL,
    "handover_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "amount_given" BIGINT NOT NULL,
    "amount_received" BIGINT,

    CONSTRAINT "handover_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bank_deposits" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "bank_account_id" UUID NOT NULL,
    "created_by" UUID NOT NULL,
    "deposited_at" DATE NOT NULL,
    "amount" BIGINT NOT NULL,
    "batches_total" BIGINT NOT NULL,
    "difference_reason" TEXT,
    "slip_media_id" UUID NOT NULL,
    "mutation_media_id" UUID NOT NULL,
    "creator_totp_verified_at" TIMESTAMPTZ NOT NULL,
    "status" "bank_deposit_status" NOT NULL DEFAULT 'PENDING_VERIFICATION',
    "verified_by" UUID,
    "verified_at" TIMESTAMPTZ,
    "verifier_totp_verified_at" TIMESTAMPTZ,
    "revision_reason" TEXT,
    "note" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bank_deposits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bank_deposit_items" (
    "id" UUID NOT NULL,
    "bank_deposit_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "amount" BIGINT NOT NULL,

    CONSTRAINT "bank_deposit_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "handovers_code_key" ON "handovers"("code");

-- CreateIndex
CREATE INDEX "handovers_receiver_id_status_idx" ON "handovers"("receiver_id", "status");

-- CreateIndex
CREATE INDEX "handovers_giver_id_status_idx" ON "handovers"("giver_id", "status");

-- CreateIndex
CREATE INDEX "handovers_status_expires_at_idx" ON "handovers"("status", "expires_at");

-- CreateIndex
CREATE INDEX "handover_items_batch_id_idx" ON "handover_items"("batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "handover_items_handover_id_batch_id_key" ON "handover_items"("handover_id", "batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "bank_deposits_code_key" ON "bank_deposits"("code");

-- CreateIndex
CREATE INDEX "bank_deposits_status_deposited_at_idx" ON "bank_deposits"("status", "deposited_at");

-- CreateIndex
CREATE INDEX "bank_deposits_created_by_idx" ON "bank_deposits"("created_by");

-- CreateIndex
CREATE INDEX "bank_deposit_items_batch_id_idx" ON "bank_deposit_items"("batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "bank_deposit_items_bank_deposit_id_batch_id_key" ON "bank_deposit_items"("bank_deposit_id", "batch_id");

-- AddForeignKey
ALTER TABLE "batch_custody_events" ADD CONSTRAINT "batch_custody_events_handover_id_fkey" FOREIGN KEY ("handover_id") REFERENCES "handovers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batch_custody_events" ADD CONSTRAINT "batch_custody_events_bank_deposit_id_fkey" FOREIGN KEY ("bank_deposit_id") REFERENCES "bank_deposits"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "handovers" ADD CONSTRAINT "handovers_giver_id_fkey" FOREIGN KEY ("giver_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "handovers" ADD CONSTRAINT "handovers_receiver_id_fkey" FOREIGN KEY ("receiver_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "handovers" ADD CONSTRAINT "handovers_give_photo_media_id_fkey" FOREIGN KEY ("give_photo_media_id") REFERENCES "media"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "handovers" ADD CONSTRAINT "handovers_receive_photo_media_id_fkey" FOREIGN KEY ("receive_photo_media_id") REFERENCES "media"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "handovers" ADD CONSTRAINT "handovers_receipt_media_id_fkey" FOREIGN KEY ("receipt_media_id") REFERENCES "media"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "handover_items" ADD CONSTRAINT "handover_items_handover_id_fkey" FOREIGN KEY ("handover_id") REFERENCES "handovers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "handover_items" ADD CONSTRAINT "handover_items_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_deposits" ADD CONSTRAINT "bank_deposits_bank_account_id_fkey" FOREIGN KEY ("bank_account_id") REFERENCES "bank_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_deposits" ADD CONSTRAINT "bank_deposits_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_deposits" ADD CONSTRAINT "bank_deposits_verified_by_fkey" FOREIGN KEY ("verified_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_deposits" ADD CONSTRAINT "bank_deposits_slip_media_id_fkey" FOREIGN KEY ("slip_media_id") REFERENCES "media"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_deposits" ADD CONSTRAINT "bank_deposits_mutation_media_id_fkey" FOREIGN KEY ("mutation_media_id") REFERENCES "media"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_deposit_items" ADD CONSTRAINT "bank_deposit_items_bank_deposit_id_fkey" FOREIGN KEY ("bank_deposit_id") REFERENCES "bank_deposits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_deposit_items" ADD CONSTRAINT "bank_deposit_items_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---- SQL manual (tidak bisa ditulis di Prisma) -------------------------------------------

-- BR-13: satu batch hanya boleh ada di satu serah terima PENDING. Status item disalin dari induknya
-- lewat kolom is_pending agar indeks parsial bisa dipakai tanpa join.
ALTER TABLE handover_items ADD COLUMN is_pending BOOLEAN NOT NULL DEFAULT true;
CREATE UNIQUE INDEX handover_items_one_pending_per_batch ON handover_items (batch_id) WHERE is_pending;

-- BR-14: penerima bukan pemberi.
ALTER TABLE handovers ADD CONSTRAINT handovers_receiver_not_giver CHECK (receiver_id <> giver_id);
ALTER TABLE handovers ADD CONSTRAINT handovers_total_nonneg CHECK (total_amount >= 0);
ALTER TABLE handovers ADD CONSTRAINT handovers_received_nonneg CHECK (received_total_amount IS NULL OR received_total_amount >= 0);
ALTER TABLE handover_items ADD CONSTRAINT handover_items_amounts_nonneg
  CHECK (amount_given >= 0 AND (amount_received IS NULL OR amount_received >= 0));
-- BR-16/17: selisih dan tolak wajib alasan.
ALTER TABLE handovers ADD CONSTRAINT handovers_reason_required
  CHECK (status NOT IN ('ACCEPTED_WITH_DISCREPANCY', 'REJECTED') OR coalesce(length(trim(reason)), 0) > 0);

-- BR-19/20/21 di tingkat data.
ALTER TABLE bank_deposits ADD CONSTRAINT bank_deposits_amount_positive CHECK (amount > 0 AND batches_total > 0);
ALTER TABLE bank_deposits ADD CONSTRAINT bank_deposits_difference_reason
  CHECK (amount = batches_total OR coalesce(length(trim(difference_reason)), 0) > 0);
ALTER TABLE bank_deposits ADD CONSTRAINT bank_deposits_verifier_not_creator
  CHECK (verified_by IS NULL OR verified_by <> created_by);
ALTER TABLE bank_deposit_items ADD CONSTRAINT bank_deposit_items_amount_nonneg CHECK (amount >= 0);

-- Izin user aplikasi (NFR-SEC-11): tabel baru ikut aturan default (SELECT, INSERT, UPDATE).
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO jejak_app;
REVOKE DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public FROM jejak_app;
REVOKE UPDATE ON audit_logs, box_histories, cash_cycle_custody_events, batch_custody_events FROM jejak_app;
