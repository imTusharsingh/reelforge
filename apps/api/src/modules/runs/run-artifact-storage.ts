import { createHash } from "node:crypto";
import { PayloadTooLargeException } from "@nestjs/common";
import { z } from "zod";
import { writeImmutableRenderObject } from "../../render-task/render-task.js";
import { ArtifactSchema, type Artifact, type Context } from "./runs.types.js";
import { maxDeliveryBytes, deliveryChunkHashes } from "../asset/content-delivery.js";
import type { StoragePort } from "../asset/storage/storage.port.js";

export async function storeRunArtifact(
  storage: StoragePort,
  context: Context,
  kind: Artifact["kind"],
  body: Buffer,
  contentType: string,
  permanent: boolean,
  immutable: boolean,
  renderScope?: { runId: string; lane: "input" | "output" },
): Promise<Artifact> {
  if (body.byteLength > maxDeliveryBytes)
    throw new PayloadTooLargeException("Run artifact exceeds 128 MiB");
  const checksumSha256 = createHash("sha256").update(body).digest("hex");
  // Distinct retention namespaces prevent draft cleanup deleting a final with identical bytes.
  const expiresAt = permanent ? null : new Date(Date.now() + 14 * 86400000).toISOString();
  const namespace = renderScope
    ? `render-${renderScope.lane}/${z.uuid().parse(renderScope.runId)}`
    : permanent
      ? "permanent"
      : `draft/${Date.parse(expiresAt!)}`;
  const objectKey = `runs/${namespace}/${checksumSha256}`;
  const artifact = ArtifactSchema.parse({
    kind,
    checksumSha256,
    objectKey,
    contentType,
    byteSize: body.length,
    deliveryChunkHashes: deliveryChunkHashes(body),
    expiresAt,
  });
  if (immutable) {
    if (!permanent) throw new Error("Immutable assembly output must be permanent");
    await writeImmutableRenderObject(
      storage,
      context.workspaceId,
      objectKey,
      body,
      contentType,
      checksumSha256,
    );
    return artifact;
  }
  await storage.putObject({
    workspaceId: context.workspaceId,
    objectKey,
    body,
    contentType,
  });
  return artifact;
}
