CREATE TABLE "run_render_tasks" (
  "attempt_id" UUID PRIMARY KEY,
  "workspace_id" UUID NOT NULL,
  "run_id" UUID NOT NULL,
  "stage_id" UUID NOT NULL,
  "input_checksum" TEXT NOT NULL,
  "launch" JSONB NOT NULL,
  "admitted_at" TIMESTAMPTZ(6) NOT NULL,
  "task_arn" TEXT,
  "reap_after" TIMESTAMPTZ(6) NOT NULL,
  "stop_requested_at" TIMESTAMPTZ(6),
  "reaped_at" TIMESTAMPTZ(6),
  CONSTRAINT "run_render_tasks_stage_fk" FOREIGN KEY ("workspace_id", "run_id", "stage_id")
    REFERENCES "video_run_steps" ("workspace_id", "run_id", "id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "run_render_tasks_reap" ON "run_render_tasks" ("reaped_at", "reap_after");
