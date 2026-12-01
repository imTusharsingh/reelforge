CREATE TABLE "provider_key_versions" (
  "workspace_id" UUID NOT NULL,
  "provider_id" TEXT NOT NULL CHECK ("provider_id" IN ('gemini', 'xai')),
  "id" VARCHAR(64) NOT NULL,
  "ciphertext" TEXT NOT NULL,
  "nonce" TEXT NOT NULL,
  "tag" TEXT NOT NULL,
  "key_version" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "provider_key_versions_pkey" PRIMARY KEY ("workspace_id", "provider_id", "id"),
  CONSTRAINT "provider_key_versions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
