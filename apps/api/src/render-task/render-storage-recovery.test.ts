import { runRenderTask } from "./render-task.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../modules/asset/storage/checksum.js";
import { LocalFilesystemStorageAdapter } from "../modules/asset/storage/local-storage.adapter.js";
import { attemptId, manifest, rendererFixture, runId, workspaceId } from "./render-task.fixture.js";
import {
  readStoppedRender,
  runStoredRenderTask,
  stoppedRenderReceipt,
  storeRenderInput,
} from "./stored-render-task.js";

describe("separate render receipt sources", () => {
  it.each(["truncated", "same-length"] as const)(
    "adopts an independently verified manifest behind a %s keyed receipt without rewriting it",
    async (damage) => {
      const root = await mkdtemp(join(tmpdir(), "reelfurnace-render-backup-"));
      try {
        const storage = new LocalFilesystemStorageAdapter(root);
        const renderer = rendererFixture();
        const ref = await storeRenderInput(storage, manifest);
        const receipt = await runStoredRenderTask(ref, renderer, storage);
        const corrupt = Buffer.alloc(damage === "truncated" ? 4 : receipt.byteSize, 0x41);
        await storage.putObject({
          workspaceId,
          objectKey: receipt.objectKey,
          body: corrupt,
          contentType: "application/json",
        });
        const writes = vi.spyOn(storage, "putObject");
        await expect(stoppedRenderReceipt(storage, ref)).resolves.toMatchObject({
          receipt,
          manifest: { workspaceId, runId, attemptId, duration: 30 },
        });
        await expect(readStoppedRender(storage, ref)).resolves.toMatchObject({
          media: { video: Buffer.from("video fixture"), cover: Buffer.from("cover fixture") },
        });
        expect(writes).not.toHaveBeenCalled();
        await expect(
          storage.getObject({ workspaceId, objectKey: receipt.objectKey }),
        ).resolves.toEqual(corrupt);
        await storage.deleteObject({
          workspaceId,
          objectKey: `render-staging/${runId}/${attemptId}/completion-${ref.inputChecksumSha256}.json`,
        });
        await expect(runStoredRenderTask(ref, renderer, storage)).resolves.toEqual(receipt);
        await expect(runStoredRenderTask(ref, renderer, storage)).resolves.toEqual(receipt);
        await expect(
          storage.getObject({ workspaceId, objectKey: receipt.objectKey }),
        ).resolves.toEqual(corrupt);
        if (damage === "same-length") {
          const verified = await stoppedRenderReceipt(storage, ref);
          if (!verified) throw new Error("Fixture has no verified backup");
          await storage.putObject({
            workspaceId,
            objectKey: verified.manifest.video.objectKey,
            body: Buffer.alloc(verified.manifest.video.byteSize, 7),
            contentType: "video/mp4",
          });
          await expect(stoppedRenderReceipt(storage, ref, true)).resolves.toBeNull();
        }
        expect(renderer.renderFromAssets).toHaveBeenCalledOnce();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["missing", "damaged"] as const)(
    "replays a historical digest receipt without FFmpeg when the pointer is %s",
    async (state) => {
      const root = await mkdtemp(join(tmpdir(), "reelfurnace-legacy-replay-"));
      try {
        const storage = new LocalFilesystemStorageAdapter(root);
        const historical = rendererFixture();
        const ref = await storeRenderInput(storage, manifest);
        const receipt = await runRenderTask(manifest, historical, storage);
        const replay = rendererFixture();
        const pointerKey = `render-staging/${runId}/${attemptId}/completion-${ref.inputChecksumSha256}.json`;
        if (state === "damaged")
          await storage.putObject({
            workspaceId,
            objectKey: pointerKey,
            body: Buffer.from("bad"),
            contentType: "application/json",
          });
        await expect(runStoredRenderTask(ref, replay, storage)).resolves.toEqual(receipt);
        expect(replay.renderFromAssets).not.toHaveBeenCalled();
        if (state === "damaged")
          await expect(storage.getObject({ workspaceId, objectKey: pointerKey })).resolves.toEqual(
            Buffer.from("bad"),
          );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    "malformed",
    "wrong digest",
    "wrong scope",
    "competing result",
    "access denial",
  ] as const)("classifies independent receipt evidence with %s in the attempt", async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "reelfurnace-render-evidence-"));
    try {
      const storage = new LocalFilesystemStorageAdapter(root);
      const renderer = rendererFixture();
      const ref = await storeRenderInput(storage, manifest);
      const receipt = await runStoredRenderTask(ref, renderer, storage);
      const prefix = `render-staging/${runId}/${attemptId}`;
      if (mode !== "competing result") {
        await storage.deleteObject({
          workspaceId,
          objectKey: `${prefix}/completion-${ref.inputChecksumSha256}.json`,
        });
      }
      const key = `${prefix}/publication-${ref.inputChecksumSha256}.json`;
      const bytes = await storage.getObject({ workspaceId, objectKey: receipt.objectKey });
      if (mode === "competing result") {
        const alternate = Buffer.from(bytes.toString().replace('"duration":30', '"duration":31'));
        expect(alternate).not.toEqual(bytes);
        await storage.putObject({
          workspaceId,
          objectKey: `${prefix}/${sha256Hex(alternate)}`,
          body: alternate,
          contentType: "application/json",
        });
        await expect(stoppedRenderReceipt(storage, ref)).rejects.toThrow(
          "Multiple verified render receipts",
        );
        return;
      }
      if (mode === "access denial") {
        const open = storage.openObject.bind(storage);
        vi.spyOn(storage, "openObject").mockImplementation((input) => {
          if (input.objectKey === key) return Promise.reject(new Error("AccessDenied"));
          return open(input);
        });
        await expect(stoppedRenderReceipt(storage, ref)).rejects.toThrow("AccessDenied");
        return;
      }
      const scoped =
        mode === "wrong scope"
          ? Buffer.from(bytes.toString().replace(workspaceId, randomUUID()))
          : bytes;
      await storage.putObject({
        workspaceId,
        objectKey: key,
        body: Buffer.from(
          mode === "malformed"
            ? "broken"
            : JSON.stringify({
                checksumSha256: mode === "wrong digest" ? "f".repeat(64) : sha256Hex(scoped),
                receipt: scoped.toString("base64"),
              }),
        ),
        contentType: "application/json",
      });
      const writes = vi.spyOn(storage, "putObject");
      await expect(stoppedRenderReceipt(storage, ref)).resolves.toMatchObject({ receipt });
      expect(writes).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
