-- Fase 2c: antrean laporan (FR-RPT-002, SRS §7 report_jobs)
CREATE TYPE "report_type" AS ENUM ('R01', 'R02', 'R03', 'R04', 'R05', 'R06', 'R07');
CREATE TYPE "report_format" AS ENUM ('PDF', 'XLSX');
CREATE TYPE "report_job_status" AS ENUM ('QUEUED', 'PROCESSING', 'DONE', 'FAILED');

CREATE TABLE "report_jobs" (
    "id" UUID NOT NULL,
    "type" "report_type" NOT NULL,
    "format" "report_format" NOT NULL,
    "params" JSONB NOT NULL,
    "status" "report_job_status" NOT NULL DEFAULT 'QUEUED',
    "requested_by" UUID NOT NULL,
    "acting_mode" "acting_mode",
    "result_media_id" UUID,
    "error_message" TEXT,
    "started_at" TIMESTAMPTZ,
    "finished_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "report_jobs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "report_jobs_requested_by_created_at_idx" ON "report_jobs"("requested_by", "created_at");
CREATE INDEX "report_jobs_status_idx" ON "report_jobs"("status");

ALTER TABLE "report_jobs" ADD CONSTRAINT "report_jobs_requested_by_fkey"
  FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "report_jobs" ADD CONSTRAINT "report_jobs_result_media_id_fkey"
  FOREIGN KEY ("result_media_id") REFERENCES "media"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hak akses aplikasi: tanpa DELETE/TRUNCATE (NFR-SEC-11).
GRANT SELECT, INSERT, UPDATE ON report_jobs TO jejak_app;
REVOKE DELETE, TRUNCATE ON report_jobs FROM jejak_app;
