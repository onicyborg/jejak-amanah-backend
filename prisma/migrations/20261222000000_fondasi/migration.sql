-- Fase 0: PostGIS, set_geog(), settings, code_sequences, audit_logs.

-- PostGIS + fungsi pengisi kolom geog dari lat/lng (SRS §7.1, §7.4).
-- Trigger per tabel (boxes, dll.) dibuat di migrasi tabel masing-masing.
CREATE EXTENSION IF NOT EXISTS postgis;

CREATE OR REPLACE FUNCTION set_geog() RETURNS trigger AS $$
BEGIN
  IF NEW.lat IS NULL OR NEW.lng IS NULL THEN
    NEW.geog := NULL;
  ELSE
    NEW.geog := ST_SetSRID(ST_MakePoint(NEW.lng, NEW.lat), 4326)::geography;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "acting_mode" AS ENUM ('WEB', 'FIELD_TEAM', 'TREASURER');

-- CreateTable
CREATE TABLE "settings" (
    "key" VARCHAR(80) NOT NULL,
    "value" JSONB NOT NULL,
    "updated_by" UUID,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "settings_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "code_sequences" (
    "id" UUID NOT NULL,
    "scope" VARCHAR(20) NOT NULL,
    "last_value" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "code_sequences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "actor_id" UUID,
    "action" VARCHAR(60) NOT NULL,
    "entity_type" VARCHAR(40),
    "entity_id" UUID,
    "before" JSONB,
    "after" JSONB,
    "ip" INET,
    "user_agent" TEXT,
    "device_id" UUID,
    "acting_mode" "acting_mode",
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "code_sequences_scope_key" ON "code_sequences"("scope");

-- CreateIndex
CREATE INDEX "audit_logs_entity_type_entity_id_idx" ON "audit_logs"("entity_type", "entity_id");

-- CreateIndex
CREATE INDEX "audit_logs_actor_id_created_at_idx" ON "audit_logs"("actor_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_logs_acting_mode_created_at_idx" ON "audit_logs"("acting_mode", "created_at");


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
