-- Intentionally one statement outside a transaction. See the rollout checklist
-- for PGOPTIONS, interrupted builds and the following exact catalog check.
CREATE INDEX CONCURRENTLY IF NOT EXISTS text_recovery_work_runnable_oldest
  ON text_recovery_work (workspace_id, dormant, last_probed_at, attempt_id);
