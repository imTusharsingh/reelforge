ALTER TABLE "workspaces"
  ADD COLUMN "provider_models" JSONB,
  ADD CONSTRAINT "workspaces_provider_models_object"
    CHECK ("provider_models" IS NULL OR jsonb_typeof("provider_models") = 'object');
