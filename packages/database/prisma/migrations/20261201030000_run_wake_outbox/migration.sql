CREATE TABLE "run_wakes" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "run_id" UUID NOT NULL,
  "dedupe_key" TEXT NOT NULL,
  "job" JSONB NOT NULL,
  "available_at" TIMESTAMPTZ(6) NOT NULL,
  "lease_token" UUID,
  "lease_until" TIMESTAMPTZ(6),
  "failures" INTEGER NOT NULL DEFAULT 0,
  "published_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "run_wakes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "run_wakes_run_fk" FOREIGN KEY ("workspace_id", "run_id")
    REFERENCES "video_runs" ("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "run_wakes_lease_pair" CHECK (("lease_token" IS NULL) = ("lease_until" IS NULL)),
  CONSTRAINT "run_wakes_failures_nonnegative" CHECK ("failures" >= 0)
);
CREATE UNIQUE INDEX "run_wakes_dedupe" ON "run_wakes" ("workspace_id", "run_id", "dedupe_key");
CREATE INDEX "run_wakes_due" ON "run_wakes" ("published_at", "available_at", "id");
