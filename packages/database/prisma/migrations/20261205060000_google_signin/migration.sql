BEGIN;
SET LOCAL lock_timeout = '3s';
-- Nullable with no default: no rewrite of existing users.
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_at timestamptz(6);
-- Both uniqueness constraints are built on the new, empty table.
CREATE TABLE IF NOT EXISTS google_identities (
  sub text PRIMARY KEY,
  user_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE
);
COMMIT;
