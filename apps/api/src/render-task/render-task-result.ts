import { createHash } from "node:crypto";
import { AlignedWordSchema } from "@reelforge/contracts";
import { z } from "zod";
import { sha256Hex } from "../modules/asset/storage/checksum.js";
import type { StoragePort, StorageReader } from "../modules/asset/storage/storage.port.js";
import type { MediaRenderer } from "../modules/composition/media-render.js";

export const maxRenderReceiptBytes = 1024 * 1024;
const verifyChunkBytes = 8 * 1024 * 1024;

const checksum = z.string().regex(/^[a-f0-9]{64}$/u);
const pointer = z.strictObject({
  objectKey: z.string().max(200),
  byteSize: z.int().positive(),
  checksumSha256: checksum,
});
export const renderResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  runId: z.uuid(),
  attemptId: z.uuid(),
  inputChecksumSha256: checksum,
  duration: z.number().min(30).max(45),
  words: z.array(AlignedWordSchema).min(1).max(4000),
  highlights: z.array(AlignedWordSchema.nullable()).max(4000),
  cues: z.array(AlignedWordSchema).min(1).max(4000),
  video: pointer.extend({
    byteSize: z
      .int()
      .positive()
      .max(128 * 1024 * 1024),
  }),
  cover: pointer.extend({
    byteSize: z
      .int()
      .positive()
      .max(25 * 1024 * 1024),
  }),
});

type Scope = {
  workspaceId: string;
  runId: string;
  attemptId: string;
  inputChecksumSha256: string;
};

type MediaResult = Awaited<ReturnType<MediaRenderer["renderFromAssets"]>>;
type Reader = Pick<StoragePort, "openObject">;

export function stagingKey(runId: string, attemptId: string, digest: string): string {
  return `render-staging/${runId}/${attemptId}/${digest}`;
}

export class InvalidRenderOutput extends Error {}

export function parseRenderJson<T>(schema: z.ZodType<T>, bytes: Buffer): T {
  try {
    return schema.parse(JSON.parse(bytes.toString("utf8")) as unknown);
  } catch (cause) {
    throw new InvalidRenderOutput("Invalid stored render JSON", { cause });
  }
}

/** Verify a private staging result against a task claim read from the database. */
export async function readStagedRender(
  storage: Reader,
  expected: Scope,
  untrustedReceipt: unknown,
): Promise<MediaResult> {
  const result = await readRenderManifest(storage, expected, untrustedReceipt);
  const [video, cover] = await Promise.all([
    readPinned(storage, expected, result.video),
    readPinned(storage, expected, result.cover),
  ]);
  return {
    video,
    cover,
    words: result.words,
    cues: result.cues,
    highlights: result.highlights,
    duration: result.duration,
  };
}

/** Owner verification never materializes the video or cover in the API process. */
export async function verifyStagedRender(
  storage: Reader,
  expected: Scope,
  untrustedReceipt: unknown,
): Promise<void> {
  const { video, cover } = await readRenderManifest(storage, expected, untrustedReceipt);
  await verifyPinnedInChunks(storage, expected, video);
  await verifyPinnedInChunks(storage, expected, cover);
}

async function readRenderManifest(
  storage: Reader,
  expected: Scope,
  untrustedReceipt: unknown,
): Promise<z.infer<typeof renderResultSchema>> {
  const receipt = pointer
    .extend({
      byteSize: z.int().positive().max(maxRenderReceiptBytes),
    })
    .safeParse(untrustedReceipt);
  if (!receipt.success) throw new InvalidRenderOutput("Invalid staged render receipt");
  const bytes = await readPinned(storage, expected, receipt.data);
  const result = parseRenderJson(renderResultSchema, bytes);
  if (
    result.workspaceId !== expected.workspaceId ||
    result.runId !== expected.runId ||
    result.attemptId !== expected.attemptId ||
    result.inputChecksumSha256 !== expected.inputChecksumSha256
  )
    throw new InvalidRenderOutput("Render result does not belong to the current task");

  return result;
}

async function readPinned(
  storage: Reader,
  expected: Scope,
  receipt: z.infer<typeof pointer>,
): Promise<Buffer> {
  return withPinnedReader(storage, expected, receipt, async (reader) => {
    const bytes = await reader.read(0, receipt.byteSize);
    assertChecksum(sha256Hex(bytes), receipt.checksumSha256);
    if (bytes.byteLength !== receipt.byteSize)
      throw new InvalidRenderOutput("Staged render size mismatch");
    return bytes;
  });
}

async function verifyPinnedInChunks(
  storage: Reader,
  expected: Scope,
  receipt: z.infer<typeof pointer>,
): Promise<void> {
  await withPinnedReader(storage, expected, receipt, async (reader) => {
    const hash = createHash("sha256");
    for (let offset = 0; offset < receipt.byteSize; offset += verifyChunkBytes) {
      const length = Math.min(verifyChunkBytes, receipt.byteSize - offset);
      const bytes = await reader.read(offset, length);
      // An interrupted storage read alone is not proof that immutable media is corrupt.
      if (bytes.byteLength !== length) throw new Error("Incomplete staged render read");
      hash.update(bytes);
    }
    assertChecksum(hash.digest("hex"), receipt.checksumSha256);
  });
}

function assertChecksum(actual: string, expected: string): void {
  if (actual !== expected) throw new InvalidRenderOutput("Staged render checksum mismatch");
}

async function withPinnedReader<T>(
  storage: Reader,
  { workspaceId, runId, attemptId }: Scope,
  { objectKey, checksumSha256, byteSize }: z.infer<typeof pointer>,
  read: (reader: StorageReader) => Promise<T>,
): Promise<T> {
  if (objectKey !== stagingKey(runId, attemptId, checksumSha256))
    throw new InvalidRenderOutput("Invalid staged render object key");
  const open = storage.openObject;
  if (!open) throw new Error("Render staging requires bounded reads");
  const reader = await open.call(storage, { workspaceId, objectKey });
  try {
    if (reader.byteSize !== byteSize) throw new InvalidRenderOutput("Staged render size mismatch");
    return await read(reader);
  } finally {
    await reader.close();
  }
}
