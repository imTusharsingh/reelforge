BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE provider_keys ADD COLUMN IF NOT EXISTS key_last4 varchar(4);
COMMIT;
