-- Fase 1: areas, users, user_devices, user_backup_codes (FR-AUTH-001..021).

-- CreateEnum
CREATE TYPE "user_role" AS ENUM ('SUPER_ADMIN', 'FIELD_TEAM', 'TREASURER');

-- CreateEnum
CREATE TYPE "user_status" AS ENUM ('ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "device_platform" AS ENUM ('ANDROID', 'WEB');

-- CreateEnum
CREATE TYPE "role_mode" AS ENUM ('FIELD_TEAM', 'TREASURER');

-- CreateTable
CREATE TABLE "areas" (
    "id" UUID NOT NULL,
    "code" VARCHAR(10) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "description" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "box_seq" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ,

    CONSTRAINT "areas_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "full_name" VARCHAR(120) NOT NULL,
    "nickname" VARCHAR(50),
    "phone" VARCHAR(20) NOT NULL,
    "username" VARCHAR(50),
    "password_hash" TEXT NOT NULL,
    "role" "user_role" NOT NULL,
    "default_area_id" UUID,
    "status" "user_status" NOT NULL DEFAULT 'ACTIVE',
    "must_change_password" BOOLEAN NOT NULL DEFAULT true,
    "totp_secret_enc" BYTEA,
    "totp_enabled_at" TIMESTAMPTZ,
    "totp_last_used_step" BIGINT,
    "totp_failed_count" INTEGER NOT NULL DEFAULT 0,
    "totp_locked_until" TIMESTAMPTZ,
    "last_login_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_devices" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "device_uid" VARCHAR(100) NOT NULL,
    "platform" "device_platform" NOT NULL,
    "model" VARCHAR(100),
    "app_version" VARCHAR(20),
    "fcm_token" TEXT,
    "refresh_token_hash" TEXT,
    "token_family_id" UUID,
    "active_mode" "role_mode",
    "active_mode_changed_at" TIMESTAMPTZ,
    "last_seen_at" TIMESTAMPTZ,
    "revoked_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_backup_codes" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "code_hash" TEXT NOT NULL,
    "used_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_backup_codes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "areas_code_key" ON "areas"("code");

-- CreateIndex
CREATE UNIQUE INDEX "users_phone_key" ON "users"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "users_username_key" ON "users"("username");

-- CreateIndex
CREATE INDEX "users_role_status_idx" ON "users"("role", "status");

-- CreateIndex
CREATE UNIQUE INDEX "user_devices_device_uid_key" ON "user_devices"("device_uid");

-- CreateIndex
CREATE INDEX "user_devices_user_id_idx" ON "user_devices"("user_id");

-- CreateIndex
CREATE INDEX "user_backup_codes_user_id_idx" ON "user_backup_codes"("user_id");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_default_area_id_fkey" FOREIGN KEY ("default_area_id") REFERENCES "areas"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_devices" ADD CONSTRAINT "user_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_backup_codes" ADD CONSTRAINT "user_backup_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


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
