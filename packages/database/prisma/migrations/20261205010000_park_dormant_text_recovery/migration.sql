BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE text_recovery_work ADD COLUMN IF NOT EXISTS dormant boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION wake_dormant_text_work() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.dormant := false;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER wake_dormant_text_work BEFORE UPDATE OF token ON text_recovery_work
  FOR EACH ROW WHEN (OLD.token IS DISTINCT FROM NEW.token) EXECUTE FUNCTION wake_dormant_text_work();
COMMIT;
