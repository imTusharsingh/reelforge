BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE run_render_tasks ADD COLUMN adopt_after_expiry boolean NOT NULL DEFAULT false;
CREATE TABLE text_recovery_work (
  workspace_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  token uuid NOT NULL DEFAULT gen_random_uuid(),
  has_spool boolean NOT NULL DEFAULT false,
  PRIMARY KEY (workspace_id, attempt_id),
  FOREIGN KEY (workspace_id, attempt_id) REFERENCES video_run_steps(workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE
);
COMMIT;

-- Evidence and its wake commit together, including writes by the preceding release.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE FUNCTION enqueue_text_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO text_recovery_work(workspace_id, attempt_id) VALUES (NEW.workspace_id, NEW.attempt_id)
  ON CONFLICT (workspace_id, attempt_id) DO UPDATE SET token = EXCLUDED.token;
  RETURN NEW;
END $$;
CREATE TRIGGER text_recovery_wake AFTER INSERT ON text_attempt_evidence
FOR EACH ROW EXECUTE FUNCTION enqueue_text_evidence();
COMMIT;

-- Bootstrap existing arms once. A settled, folded, retired arm needs no object probes.
INSERT INTO text_recovery_work(workspace_id, attempt_id)
SELECT e.workspace_id, e.attempt_id FROM text_attempt_evidence e
LEFT JOIN text_attempt_projections p USING (workspace_id, attempt_id)
GROUP BY e.workspace_id, e.attempt_id, p.applied_sequence
HAVING max(e.sequence) > coalesce(p.applied_sequence, 0)
  OR (bool_or(e.kind = 'ARMED') AND NOT (
    bool_or(e.kind = 'NOT_DISPATCHED') OR
    (bool_or(e.kind = 'SENDER_RETIRED') AND bool_or(e.kind IN ('SUCCEEDED','REJECTED','OWNER_CONFIRMED')))
  ))
ON CONFLICT DO NOTHING;

-- Update only house-authored starter credits, retaining terms and immutable provenance snapshots.
UPDATE character_templates SET rights_holder = 'ReelFurnace project authors (formerly ReelForge)'
WHERE starter_asset_key IN ('starter-nova','starter-atlas') AND license_type='CC0-1.0' AND rights_holder='ReelForge project authors';
UPDATE assets SET rights_holder = 'ReelFurnace project authors (formerly ReelForge)'
WHERE ownership='STARTER_LIBRARY' AND object_key IN ('starter-library/starter-nova.png','starter-library/starter-atlas.png')
  AND license_type='CC0-1.0' AND rights_holder='ReelForge project authors';
