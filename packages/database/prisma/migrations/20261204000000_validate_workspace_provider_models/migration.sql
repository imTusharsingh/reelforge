BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "workspaces" VALIDATE CONSTRAINT "workspaces_provider_models_object";
COMMIT;
