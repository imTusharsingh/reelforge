import { randomUUID } from "node:crypto";
import { ServiceUnavailableException } from "@nestjs/common";
import type { Database, WorkspaceContext } from "../identity/identity.types.js";
import type { AssetRecord, AssetRights } from "./asset.types.js";
import { buildAssetObjectKey, type ValidatedUpload } from "./asset.validation.js";
import { deliveryChunkHashes } from "./content-delivery.js";
import type { StoragePort } from "./storage/storage.port.js";

type PersistedAsset = Awaited<ReturnType<Database["asset"]["create"]>>;

export async function reserveNewUpload(
  db: Database,
  context: WorkspaceContext,
  validated: ValidatedUpload,
  rights: AssetRights,
  assetId = randomUUID(),
): Promise<PersistedAsset> {
  const objectKey = buildAssetObjectKey(assetId, 1, validated.mediaType);
  return db.asset.create({
    data: {
      id: assetId,
      workspaceId: context.workspaceId,
      objectKey,
      mediaType: validated.mediaType,
      filename: validated.filename,
      byteSize: validated.byteSize,
      checksumSha256: validated.checksumSha256,
      version: 1,
      rootAssetId: assetId,
      ownership: rights.ownership,
      status: "PENDING",
      licenseType: rights.licenseType,
      ...(rights.licenseTerms === undefined ? {} : { licenseTerms: rights.licenseTerms }),
      rightsHolder: rights.rightsHolder,
      rightsAttestedAt: new Date(),
      createdByUserId: context.userId,
    },
  });
}

export async function writeAndPublishAsset(
  db: Database,
  storage: StoragePort,
  context: WorkspaceContext,
  pending: PersistedAsset,
  body: Buffer,
  keepPendingOnFailure = false,
): Promise<AssetRecord> {
  let stored;
  try {
    stored = await storage.putObject({
      workspaceId: context.workspaceId,
      objectKey: pending.objectKey,
      body,
      contentType: pending.mediaType,
    });
  } catch {
    if (!keepPendingOnFailure)
      await db.asset
        .update({
          where: { workspaceId_id: { workspaceId: context.workspaceId, id: pending.id } },
          data: { status: "FAILED" },
        })
        .catch(() => undefined);
    throw new ServiceUnavailableException(
      "Asset storage write failed; the upload was not recorded as successful",
    );
  }
  if (stored.checksumSha256 !== pending.checksumSha256 || stored.byteSize !== pending.byteSize) {
    if (!keepPendingOnFailure)
      await db.asset
        .update({
          where: { workspaceId_id: { workspaceId: context.workspaceId, id: pending.id } },
          data: { status: "FAILED" },
        })
        .catch(() => undefined);
    throw new ServiceUnavailableException(
      "Asset storage returned a checksum or size that does not match the uploaded bytes",
    );
  }
  return db.asset.update({
    where: { workspaceId_id: { workspaceId: context.workspaceId, id: pending.id } },
    data: {
      status: "PUBLISHED",
      checksumSha256: stored.checksumSha256,
      byteSize: stored.byteSize,
      deliveryChunkHashes: deliveryChunkHashes(body),
    },
  });
}
