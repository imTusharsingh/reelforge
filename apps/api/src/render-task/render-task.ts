import { NarratorPaceSchema } from "@reelforge/contracts";
import { z } from "zod";
import { sha256Hex } from "../modules/asset/storage/checksum.js";
import {
  StorageObjectNotFoundError,
  type StoragePort,
  type StoragePutResult,
} from "../modules/asset/storage/storage.port.js";
import type { MediaRenderer } from "../modules/composition/media-render.js";
import { maxRenderReceiptBytes, renderResultSchema, stagingKey } from "./render-task-result.js";

const renderAssetSchema = z
  .strictObject({
    objectKey: z
      .string()
      .regex(
        /^runs\/(?:permanent|draft\/\d+|(?:render-input|render-output)\/[a-f0-9-]{36})\/[a-f0-9]{64}$/u,
      ),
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
    ({ runId, clips, narration, music }) =>
      [...clips.map(({ receipt }) => receipt), narration, music].every(
        ({ objectKey }) =>
          !objectKey.startsWith("runs/render-") ||
          objectKey.startsWith(`runs/render-input/${runId}/`),
      ),
    { message: "A retained render input must belong to its run" },
  )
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
  storage: Pick<StoragePort, "putObject" | "openObject">,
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
  const write = (body: Buffer, contentType: string): Promise<StoragePutResult> => {
    const digest = sha256Hex(body);
    return writeImmutableRenderObject(
      storage,
      workspaceId,
      stagingKey(runId, attemptId, digest),
      body,
      contentType,
      digest,
    );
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

/** A lost acknowledgment or a duplicate can only accept the identical immutable winner. */
export async function writeImmutableRenderObject(
  storage: Pick<StoragePort, "putObject" | "openObject">,
  workspaceId: string,
  objectKey: string,
  body: Buffer,
  contentType: string,
  checksumSha256 = sha256Hex(body),
): Promise<StoragePutResult> {
  const expected = { objectKey, byteSize: body.length, checksumSha256 };
  try {
    const result = await storage.putObject({
      workspaceId,
      objectKey,
      contentType,
      body,
      ifAbsent: true,
    });
    if (
      result.objectKey !== expected.objectKey ||
      result.checksumSha256 !== expected.checksumSha256 ||
      result.byteSize !== expected.byteSize
    )
      throw new Error("Storage receipt does not match render output");
    return expected;
  } catch (error) {
    if (!storage.openObject) throw error;
    const reader = await storage.openObject({ workspaceId, objectKey }).catch((cause: unknown) => {
      if (cause instanceof StorageObjectNotFoundError) throw error;
      throw cause;
    });
    try {
      if (reader.byteSize !== body.length) throw new Error("Immutable render object conflicts");
      const chunkSize = 8 * 1024 * 1024;
      for (let offset = 0; offset < body.length; offset += chunkSize) {
        const expected = body.subarray(offset, offset + chunkSize);
        const received = await reader.read(offset, expected.length);
        if (received.length !== expected.length)
          throw new Error("Incomplete immutable render object read");
        if (!received.equals(expected)) throw new Error("Immutable render object conflicts");
      }
      return expected;
    } finally {
      await reader.close();
    }
  }
}
