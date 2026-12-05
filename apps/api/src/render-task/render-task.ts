import { NarratorPaceSchema } from "@reelforge/contracts";
import { z } from "zod";
import { sha256Hex } from "../modules/asset/storage/checksum.js";
import type { StoragePort, StoragePutResult } from "../modules/asset/storage/storage.port.js";
import type { MediaRenderer } from "../modules/composition/media-render.js";
import { maxRenderReceiptBytes, renderResultSchema, stagingKey } from "./render-task-result.js";

const renderAssetSchema = z
  .strictObject({
    objectKey: z.string().regex(/^runs\/(?:permanent|draft\/\d+)\/[a-f0-9]{64}$/u),
    checksumSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .refine(({ objectKey, checksumSha256 }) => objectKey.endsWith(`/${checksumSha256}`), {
    message: "Render inputs must point to content-addressed objects",
  });

export const renderTaskSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    runId: z.uuid(),
    attemptId: z.uuid(),
    workspaceId: z.uuid(),
    clips: z
      .array(
        z.strictObject({
          receipt: renderAssetSchema,
          seconds: z.number().positive().max(45),
          transition: z.string().trim().min(1).max(50),
        }),
      )
      .min(1)
      .max(45),
    narration: renderAssetSchema,
    music: renderAssetSchema,
    transcript: z.string().trim().min(1).max(8000),
    language: z.string().trim().min(1).max(100),
    pace: NarratorPaceSchema,
  })
  .refine(
    ({ clips }) => {
      const duration = clips.reduce((sum, clip) => sum + clip.seconds, 0);
      return duration >= 30 && duration <= 45;
    },
    { message: "A Short must run 30 to 45 seconds" },
  );

type RenderTask = z.infer<typeof renderTaskSchema>;

export function renderTaskChecksum(task: RenderTask): string {
  return sha256Hex(Buffer.from(JSON.stringify(task)));
}

/**
 * Render one immutable input without opening a database, queue or provider connection.
 * This produces private staging objects only. The API must verify and fence adoption
 * against the current run attempt before registering any output as a deliverable.
 */
export async function runRenderTask(
  input: unknown,
  renderer: Pick<MediaRenderer, "renderFromAssets">,
  storage: Pick<StoragePort, "putObject">,
  authorizeReceipt?: (body: Buffer) => Promise<void>,
): Promise<StoragePutResult> {
  const task = renderTaskSchema.parse(input);
  const { workspaceId, runId, attemptId, clips, narration, music, transcript, language, pace } =
    task;
  const { video, cover, ...metadata } = await renderer.renderFromAssets({
    workspaceId,
    clips,
    narration,
    music,
    transcript,
    language,
    pace,
  });
  if (!video.length || video.length > 128 * 1024 * 1024 || !cover.length) {
    throw new Error("Render output size is unsupported");
  }
  const write = async (body: Buffer, contentType: string): Promise<StoragePutResult> => {
    const checksumSha256 = sha256Hex(body);
    const objectKey = stagingKey(runId, attemptId, checksumSha256);
    const result = await storage.putObject({ workspaceId, objectKey, contentType, body });
    if (
      result.objectKey !== objectKey ||
      result.checksumSha256 !== checksumSha256 ||
      result.byteSize !== body.length
    )
      throw new Error("Storage receipt does not match render output");
    return result;
  };
  const result = renderResultSchema.parse({
    schemaVersion: 1,
    workspaceId,
    runId,
    attemptId,
    inputChecksumSha256: renderTaskChecksum(task),
    ...metadata,
    video: await write(video, "video/mp4"),
    cover: await write(cover, "image/jpeg"),
  });
  // Commit the receipt only after both objects are stored. A retry never overwrites
  // different bytes at a key, and partial writes aren't visible as completed jobs.
  const receipt = Buffer.from(JSON.stringify(result));
  if (receipt.length > maxRenderReceiptBytes) throw new Error("Render receipt is too large");
  await authorizeReceipt?.(receipt);
  return write(receipt, "application/json");
}
