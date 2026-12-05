import { randomBytes } from "node:crypto";

export function runArtifactSigningKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const encoded = env.RUN_ARTIFACT_SIGNING_KEY?.trim();
  if (!encoded) {
    if (env.NODE_ENV === "production")
      throw new Error("RUN_ARTIFACT_SIGNING_KEY is required in production");
    return randomBytes(32);
  }

  const key = Buffer.from(encoded, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== encoded)
    throw new Error("RUN_ARTIFACT_SIGNING_KEY must be 32 bytes encoded as unpadded base64url");
  return key;
}
