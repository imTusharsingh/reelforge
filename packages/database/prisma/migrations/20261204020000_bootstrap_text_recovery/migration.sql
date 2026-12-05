BEGIN;
SET LOCAL lock_timeout = '5s';

-- Earlier workers could spool without a database wake, even after owner settlement.
-- Give every non-imported arm a probe; the runtime retires the wake once resolved.
INSERT INTO text_recovery_work(workspace_id, attempt_id, has_spool)
SELECT e.workspace_id, e.attempt_id,
  bool_or(e.kind = 'ARMED' AND e.nonce NOT LIKE 'legacy:%')
FROM text_attempt_evidence e
LEFT JOIN text_attempt_projections p USING (workspace_id, attempt_id)
GROUP BY e.workspace_id, e.attempt_id, p.applied_sequence
HAVING max(e.sequence) > coalesce(p.applied_sequence, 0)
  OR bool_or(e.kind = 'ARMED' AND e.nonce NOT LIKE 'legacy:%')
ON CONFLICT (workspace_id, attempt_id) DO UPDATE
SET token = EXCLUDED.token, has_spool = text_recovery_work.has_spool OR EXCLUDED.has_spool;

-- Update only house-authored starter credits, retaining terms and immutable provenance snapshots.
UPDATE character_templates SET rights_holder = 'ReelFurnace project authors (formerly ReelForge)'
WHERE starter_asset_key IN ('starter-nova','starter-atlas') AND license_type='CC0-1.0' AND rights_holder='ReelForge project authors';
UPDATE assets SET rights_holder = 'ReelFurnace project authors (formerly ReelForge)'
WHERE ownership='STARTER_LIBRARY' AND object_key IN ('starter-library/starter-nova.png','starter-library/starter-atlas.png')
  AND license_type='CC0-1.0' AND rights_holder='ReelForge project authors';
COMMIT;
