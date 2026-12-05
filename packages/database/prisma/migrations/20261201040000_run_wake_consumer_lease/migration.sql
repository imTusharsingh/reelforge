ALTER TABLE "run_wakes"
  ADD COLUMN "processing_token" UUID,
  ADD COLUMN "processing_until" TIMESTAMPTZ(6),
  ADD COLUMN "completed_at" TIMESTAMPTZ(6),
  ADD CONSTRAINT "run_wakes_processing_pair"
    CHECK (("processing_token" IS NULL) = ("processing_until" IS NULL));
