import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { S3Client } from "@aws-sdk/client-s3";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { LocalFilesystemStorageAdapter } from "./local-storage.adapter.js";
import { S3StorageAdapter } from "./s3-storage.adapter.js";
import { S3DirectUpload } from "./s3-direct-upload.js";
import type { StoragePort } from "./storage.port.js";

export function createStorageAdapter(env: NodeJS.ProcessEnv = process.env): StoragePort {
  const driver = (env.STORAGE_DRIVER ?? "local").trim().toLowerCase();
  if (driver === "local") {
    const configuredRoot = env.STORAGE_LOCAL_ROOT?.trim();
    if (env.NODE_ENV === "production" && (!configuredRoot || !isAbsolute(configuredRoot)))
      throw new Error("STORAGE_LOCAL_ROOT must be an absolute path in production");
    return new LocalFilesystemStorageAdapter(
      configuredRoot && configuredRoot.length > 0
        ? configuredRoot
        : join(tmpdir(), "reelforge-storage"),
    );
  }
  if (driver === "s3") return createS3Adapter(env);
  throw new Error(`Unsupported STORAGE_DRIVER "${driver}". Expected "local" or "s3".`);
}

function createS3Adapter(env: NodeJS.ProcessEnv): StoragePort {
  const bucket = env.STORAGE_S3_BUCKET?.trim();
  const region = env.STORAGE_S3_REGION?.trim();
  const signing = env.STORAGE_S3_SIGNED_DOWNLOADS === "1";
  const uploadBucket = env.STORAGE_S3_UPLOAD_BUCKET?.trim();
  const endpoint = env.STORAGE_S3_ENDPOINT?.trim() || undefined;
  const accessKeyId = env.STORAGE_S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.STORAGE_S3_SECRET_ACCESS_KEY?.trim();
  if (!bucket || !region)
    throw new Error("S3 storage requires STORAGE_S3_BUCKET and STORAGE_S3_REGION");
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey))
    throw new Error("S3 storage credentials must be supplied as a pair");
  if (uploadBucket && (endpoint || uploadBucket === bucket))
    throw new Error("Direct upload requires a separate AWS S3 staging bucket");
  if (signing && endpoint) throw new Error("Signed downloads require AWS S3 versioning");
  if (endpoint) {
    if (!accessKeyId || !secretAccessKey)
      throw new Error("Custom S3 endpoints require explicit storage credentials");
    const url = new URL(endpoint);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      throw new Error("STORAGE_S3_ENDPOINT must be an HTTPS origin");
  }

  const client = new S3Client({
    region,
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
    ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {}),
    ...((signing || uploadBucket) && { ignoreConfiguredEndpointUrls: true }),
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return new S3StorageAdapter(
    client,
    bucket,
    signing
      ? (command, expiresIn): Promise<string> => getSignedUrl(client, command, { expiresIn })
      : undefined,
    uploadBucket ? new S3DirectUpload(client, uploadBucket) : undefined,
    !endpoint,
  );
}
