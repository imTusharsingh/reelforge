import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi, type Mock } from "vitest";
import { sha256Hex } from "../modules/asset/storage/checksum.js";
import { LocalFilesystemStorageAdapter } from "../modules/asset/storage/local-storage.adapter.js";
import type { MediaRenderer } from "../modules/composition/media-render.js";
import {
  readRenderCompletion,
  runStoredRenderTask,
  storeRenderInput,
} from "./stored-render-task.js";
import { readStagedRender } from "./render-task-result.js";
import { renderTaskChecksum, renderTaskSchema, runRenderTask } from "./render-task.js";

const workspaceId = "8448b925-3e38-4455-9c33-91ce2302be5c";
const runId = "dcc6f193-a20f-4368-95e1-69b191df8df9";
const attemptId = "e7bb94e8-751f-43ed-9de5-5d7fc6b6e12c";
const checksum = "a".repeat(64);
const asset = { objectKey: `runs/permanent/${checksum}`, checksumSha256: checksum };
const manifest = {
  schemaVersion: 1,
  workspaceId,
  runId,
  attemptId,
  clips: [{ receipt: asset, seconds: 30, transition: "cut" }],
  narration: asset,
  music: asset,
  transcript: "Demo",
  language: "English",
  pace: 1,
};

function rendererFixture(): { renderFromAssets: Mock<MediaRenderer["renderFromAssets"]> } {
  return {
    renderFromAssets: vi.fn(async () => ({
      video: Buffer.from("video fixture"),
      cover: Buffer.from("cover fixture"),
      words: [{ text: "Demo", start: 0, end: 1 }],
      highlights: [null],
      cues: [{ text: "Demo", start: 0, end: 1 }],
      duration: 30,
    })),
  };
}

describe("standalone render task", () => {
  it("writes content-addressed staging only and returns a stable receipt on duplicate execution", async () => {
    const root = await mkdtemp(join(tmpdir(), "reelfurnace-render-task-"));
    try {
      const storage = new LocalFilesystemStorageAdapter(root);
      const renderer = rendererFixture();
      const saved = await runRenderTask(manifest, renderer, storage);
      expect(saved.objectKey).toMatch(new RegExp(`^render-staging/${runId}/${attemptId}/`));
      const bytes = await storage.getObject({ workspaceId, objectKey: saved.objectKey });
      expect(sha256Hex(bytes)).toBe(saved.checksumSha256);
      const receipt = JSON.parse(bytes.toString());
      expect(receipt).toMatchObject({
        schemaVersion: 1,
        workspaceId,
        runId,
        attemptId,
        duration: 30,
        words: [{ text: "Demo", start: 0, end: 1 }],
      });
      const video = await storage.getObject({ workspaceId, objectKey: receipt.video.objectKey });
      expect(sha256Hex(video)).toBe(receipt.video.checksumSha256);
      const scope = {
        workspaceId,
        runId,
        attemptId,
        inputChecksumSha256: renderTaskChecksum(renderTaskSchema.parse(manifest)),
      };
      await expect(readStagedRender(storage, scope, saved)).resolves.toMatchObject({
        video,
        duration: 30,
      });
      await expect(
        readStagedRender(storage, { ...scope, attemptId: runId }, saved),
      ).rejects.toThrow("Invalid staged render object key");
      await expect(
        readStagedRender(storage, { ...scope, inputChecksumSha256: "b".repeat(64) }, saved),
      ).rejects.toThrow("does not belong to the current task");
      const retried = await runRenderTask(manifest, renderer, storage);
      expect(retried).toEqual(saved);
      const newAttempt = await runRenderTask({ ...manifest, attemptId: runId }, renderer, storage);
      expect(newAttempt.objectKey).not.toBe(saved.objectKey);
      await storage.putObject({
        workspaceId,
        objectKey: receipt.video.objectKey,
        body: Buffer.alloc(video.length, 7),
        contentType: "video/mp4",
      });
      await expect(readStagedRender(storage, scope, saved)).rejects.toThrow("checksum mismatch");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { providerKey: "unexpected" },
    { clips: [{ ...manifest.clips[0], motion: "push-in" }] },
    { attemptId: "../escape" },
    { clips: [{ ...manifest.clips[0], seconds: 29 }] },
    { narration: { ...asset, checksumSha256: "b".repeat(64) } },
  ])("rejects unsafe or unsupported input before rendering", async (change) => {
    const renderer = rendererFixture();
    const putObject = vi.fn();
    await expect(
      runRenderTask({ ...manifest, ...change }, renderer, { putObject }),
    ).rejects.toThrow();
    expect(renderer.renderFromAssets).not.toHaveBeenCalled();
    expect(putObject).not.toHaveBeenCalled();
  });

  it("never acknowledges a completed render when a staged write fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "reelfurnace-render-task-"));
    try {
      const storage = new LocalFilesystemStorageAdapter(root);
      const renderer = rendererFixture();
      const putObject = vi.fn(storage.putObject.bind(storage));
      putObject
        .mockImplementationOnce(storage.putObject.bind(storage))
        .mockRejectedValueOnce(new Error("Interrupted cover write"));
      await expect(runRenderTask(manifest, renderer, { putObject })).rejects.toThrow(
        "Interrupted cover write",
      );
      expect(putObject.mock.calls.map(([input]) => input.contentType)).toEqual([
        "video/mp4",
        "image/jpeg",
      ]);
      await expect(runRenderTask(manifest, renderer, storage)).resolves.toMatchObject({
        objectKey: expect.stringContaining(`/${attemptId}/`),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("passes an immutable manifest through shared storage and reuses a completed task", async () => {
    const root = await mkdtemp(join(tmpdir(), "reelfurnace-stored-render-"));
    try {
      const caller = new LocalFilesystemStorageAdapter(root);
      const worker = new LocalFilesystemStorageAdapter(root);
      const renderer = rendererFixture();
      const ref = await storeRenderInput(caller, manifest);
      expect(Object.keys(ref).sort()).toEqual([
        "attemptId",
        "inputChecksumSha256",
        "runId",
        "workspaceId",
      ]);
      await expect(readRenderCompletion(caller, ref)).resolves.toBeNull();
      const first = await runStoredRenderTask(ref, renderer, worker);
      await expect(readRenderCompletion(caller, ref)).resolves.toEqual(first);
      await expect(readStagedRender(caller, ref, first)).resolves.toMatchObject({ duration: 30 });
      await expect(runStoredRenderTask(ref, renderer, worker)).resolves.toEqual(first);
      expect(renderer.renderFromAssets).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects replaced manifests before running the renderer", async () => {
    const root = await mkdtemp(join(tmpdir(), "reelfurnace-stored-render-"));
    try {
      const storage = new LocalFilesystemStorageAdapter(root);
      const renderer = rendererFixture();
      const ref = await storeRenderInput(storage, manifest);
      await storage.putObject({
        workspaceId,
        objectKey: `render-staging/${runId}/${attemptId}/input-${ref.inputChecksumSha256}.json`,
        body: Buffer.from(JSON.stringify({ ...manifest, transcript: "changed" })),
        contentType: "application/json",
      });
      await expect(runStoredRenderTask(ref, renderer, storage)).rejects.toThrow(
        "integrity validation",
      );
      expect(renderer.renderFromAssets).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
