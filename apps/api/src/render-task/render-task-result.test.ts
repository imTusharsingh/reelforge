import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../modules/asset/storage/checksum.js";
import type { StorageReader } from "../modules/asset/storage/storage.port.js";
import { stagingKey, verifyStagedRender } from "./render-task-result.js";

const mib = 1024 * 1024;
const chunk = Buffer.alloc(8 * mib, 0x84);
const videoBytes = 128 * mib;
const coverBytes = 25 * mib;

function digestOfLength(total: number): string {
  const hash = createHash("sha256");
  for (let offset = 0; offset < total; offset += chunk.length)
    hash.update(chunk.subarray(0, Math.min(chunk.length, total - offset)));
  return hash.digest("hex");
}

describe("bounded verification of a saved render", () => {
  it.each([false, true])(
    "verifies max-sized media in chunks and detects tail corruption (%s)",
    async (corruptTail) => {
      const scope = {
        workspaceId: randomUUID(),
        runId: randomUUID(),
        attemptId: randomUUID(),
        inputChecksumSha256: "a".repeat(64),
      };
      const pointer = (
        checksumSha256: string,
        byteSize: number,
      ): {
        checksumSha256: string;
        byteSize: number;
        objectKey: string;
      } => ({
        checksumSha256,
        byteSize,
        objectKey: stagingKey(scope.runId, scope.attemptId, checksumSha256),
      });
      const video = pointer(digestOfLength(videoBytes), videoBytes);
      const cover = pointer(digestOfLength(coverBytes), coverBytes);
      const cue = { text: "Fixture", start: 0, end: 1 };
      const manifest = Buffer.from(
        JSON.stringify({
          ...scope,
          schemaVersion: 1,
          duration: 30,
          words: [cue],
          cues: [cue],
          highlights: [null],
          video,
          cover,
        }),
      );
      const receipt = pointer(sha256Hex(manifest), manifest.length);
      const close = vi.fn<StorageReader["close"]>().mockResolvedValue();
      const readVideo = vi
        .fn<StorageReader["read"]>()
        .mockImplementation(async (offset, length) => {
          expect(length).toBeLessThanOrEqual(chunk.length);
          if (!corruptTail || offset + length !== video.byteSize) return chunk.subarray(0, length);
          const corrupt = Buffer.from(chunk.subarray(0, length));
          corrupt[length - 1] = 0;
          return corrupt;
        });
      const readCover = vi
        .fn<StorageReader["read"]>()
        .mockImplementation(async (_offset, length) => {
          expect(length).toBeLessThanOrEqual(chunk.length);
          return chunk.subarray(0, length);
        });
      const openObject = async ({ objectKey }: { objectKey: string }): Promise<StorageReader> => {
        if (objectKey === video.objectKey)
          return { byteSize: video.byteSize, read: readVideo, close };
        if (objectKey === cover.objectKey)
          return { byteSize: cover.byteSize, read: readCover, close };
        expect(objectKey).toBe(receipt.objectKey);
        return { byteSize: receipt.byteSize, read: vi.fn().mockResolvedValue(manifest), close };
      };
      const checking = verifyStagedRender({ openObject }, scope, receipt);
      if (corruptTail) await expect(checking).rejects.toThrow("checksum mismatch");
      else await expect(checking).resolves.toBeUndefined();
      expect(readVideo).toHaveBeenCalledTimes(16);
      expect(readVideo.mock.lastCall).toEqual([120 * mib, 8 * mib]);
      expect(readCover).toHaveBeenCalledTimes(corruptTail ? 0 : 4);
      expect(close).toHaveBeenCalledTimes(corruptTail ? 2 : 3);
    },
  );
});
