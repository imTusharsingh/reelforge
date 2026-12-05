-- One transaction prevents partial installation; the IF NOT EXISTS forms also recover
-- the matching column/table if an earlier preview committed only its first phase.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE run_render_tasks ADD COLUMN IF NOT EXISTS adopt_after_expiry boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS text_recovery_work (
  workspace_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  token uuid NOT NULL DEFAULT gen_random_uuid(),
  has_spool boolean NOT NULL DEFAULT false,
  PRIMARY KEY (workspace_id, attempt_id),
  FOREIGN KEY (workspace_id, attempt_id) REFERENCES video_run_steps(workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE
);

-- Evidence and its wake commit together, including writes by the preceding release.
CREATE OR REPLACE FUNCTION enqueue_text_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO text_recovery_work(workspace_id, attempt_id) VALUES (NEW.workspace_id, NEW.attempt_id)
  ON CONFLICT (workspace_id, attempt_id) DO UPDATE SET token = EXCLUDED.token;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER text_recovery_wake AFTER INSERT ON text_attempt_evidence
FOR EACH ROW EXECUTE FUNCTION enqueue_text_evidence();
COMMIT;
