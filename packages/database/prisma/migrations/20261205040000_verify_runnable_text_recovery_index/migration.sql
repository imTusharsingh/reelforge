BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_am am ON am.oid = c.relam
    WHERE i.indrelid = 'text_recovery_work'::regclass
      AND c.relname = 'text_recovery_work_runnable_oldest'
      AND i.indisvalid AND i.indisready AND i.indislive
      AND am.amname = 'btree'
      AND i.indnkeyatts = 4 AND i.indnatts = 4
      AND i.indpred IS NULL AND i.indexprs IS NULL
      AND ARRAY(
        SELECT pg_get_indexdef(i.indexrelid, key_number, true)
        FROM generate_series(1, 4) AS key_number
      ) = ARRAY['workspace_id', 'dormant', 'last_probed_at', 'attempt_id']
  ) THEN
    RAISE EXCEPTION 'Runnable text recovery index is invalid or mismatched; follow the README repair procedure';
  END IF;
END $$;

COMMIT;
