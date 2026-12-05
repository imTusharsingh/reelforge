import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../modules/asset/storage/checksum.js";
import { LocalFilesystemStorageAdapter } from "../modules/asset/storage/local-storage.adapter.js";
import {
  arbitrateRenderReplacement,
  readRenderCompletion,
  stoppedRenderReceipt,
  runStoredRenderTask,
  storeRenderInput,
} from "./stored-render-task.js";
import { readStagedRender } from "./render-task-result.js";
import { referenceForWriter } from "./render-task-protocol.js";
import { renderTaskChecksum, renderTaskSchema, runRenderTask } from "./render-task.js";

import {
  asset,
  attemptId,
  checksum,
  manifest,
  rendererFixture,
  runId,
  workspaceId,
} from "./render-task.fixture.js";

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
  it("sees the same slot close after inventory and never encodes", async () => {
    const root = await mkdtemp(join(tmpdir(), "reelfurnace-inventory-close-"));
    try {
      const storage = new LocalFilesystemStorageAdapter(root);
      const reference = referenceForWriter(
        {
          workspaceId,
          runId,
          attemptId,
          inputChecksumSha256: renderTaskChecksum(renderTaskSchema.parse(manifest)),
        },
        {
          protocol: "handoff-v1",
          taskDefinition: "arn:aws:ecs:us-east-1:123456789012:task-definition/render:12",
          container: "render",
          image: "registry.example/render@sha256:" + checksum,
        },
      );
      await storeRenderInput(storage, manifest, reference);
      const list = storage.listRenderReceipts.bind(storage);
      const writer = rendererFixture();
      const inventory = vi.spyOn(storage, "listRenderReceipts").mockImplementation(async function* (
        ...args
      ) {
        yield* list(...args);
        await arbitrateRenderReplacement(storage, reference, randomUUID());
      });
      await expect(runStoredRenderTask(reference, writer, storage)).rejects.toThrow(
        "publication was fenced",
      );
      expect(inventory).toHaveBeenCalledOnce();
      expect(writer.renderFromAssets).not.toHaveBeenCalled();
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

  it.each(["receipt", "completion"] as const)(
    "resumes the same encode after an interruption before the %s acknowledgment",
    async (step) => {
      const root = await mkdtemp(join(tmpdir(), "reelfurnace-render-replay-"));
      try {
        const storage = new LocalFilesystemStorageAdapter(root);
        const renderer = rendererFixture();
        const ref = await storeRenderInput(storage, manifest);
        const put = storage.putObject.bind(storage);
        let interrupted = false;
        const observed = vi.spyOn(storage, "putObject").mockImplementation(async (input) => {
          const receipt =
            input.contentType === "application/json" && /\/[a-f0-9]{64}$/u.test(input.objectKey);
          if (
            !interrupted &&
            (step === "receipt" ? receipt : input.objectKey.includes("/completion-"))
          ) {
            interrupted = true;
            throw new Error("Stopped before persisting the next write");
          }
          return put(input);
        });
        await expect(runStoredRenderTask(ref, renderer, storage)).rejects.toThrow(
          "Stopped before persisting the next write",
        );
        const resumed = await runStoredRenderTask(ref, renderer, storage);
        await expect(readRenderCompletion(storage, ref)).resolves.toEqual(resumed);
        await expect(runStoredRenderTask(ref, renderer, storage)).resolves.toEqual(resumed);
        expect(renderer.renderFromAssets).toHaveBeenCalledOnce();
        for (const type of ["video/mp4", "image/jpeg"]) {
          expect(observed.mock.calls.filter(([input]) => input.contentType === type)).toHaveLength(
            1,
          );
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("coalesces duplicate encode admission and recognizes a lost final write reply", async () => {
    const root = await mkdtemp(join(tmpdir(), "reelfurnace-render-duplicate-"));
    try {
      const storage = new LocalFilesystemStorageAdapter(root);
      const renderer = rendererFixture();
      const ref = await storeRenderInput(storage, manifest);
      const put = storage.putObject.bind(storage);
      const observed = vi.spyOn(storage, "putObject").mockImplementation(async (input) => {
        const result = await put(input);
        if (input.objectKey.includes("/completion-")) throw new Error("Lost applied PUT reply");
        return result;
      });
      const [first, repeated] = await Promise.all([
        runStoredRenderTask(ref, renderer, storage),
        runStoredRenderTask(ref, renderer, storage),
      ]);
      expect(repeated).toEqual(first);
      await expect(readRenderCompletion(storage, ref)).resolves.toEqual(first);
      await expect(runStoredRenderTask(ref, renderer, storage)).resolves.toEqual(first);
      expect(renderer.renderFromAssets).toHaveBeenCalledOnce();
      expect(
        observed.mock.calls.filter(([input]) => input.objectKey.includes("/completion-")),
      ).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("only an explicit decision closes a modern slot, and verifies the winner after a lost reply", async () => {
    const root = await mkdtemp(join(tmpdir(), "reelfurnace-render-fenced-"));
    try {
      const storage = new LocalFilesystemStorageAdapter(root);
      const renderer = rendererFixture();
      const id = {
        workspaceId,
        runId,
        attemptId,
        inputChecksumSha256: renderTaskChecksum(renderTaskSchema.parse(manifest)),
      };
      const reference = referenceForWriter(id, {
        protocol: "handoff-v1",
        taskDefinition: "arn:aws:ecs:us-east-1:123456789012:task-definition/render:12",
        container: "render",
        image: "registry.example/render@sha256:" + checksum,
      });
      await storeRenderInput(storage, manifest, reference);
      const put = storage.putObject.bind(storage);
      const observed = vi.spyOn(storage, "putObject").mockImplementation(async (input) => {
        const result = await put(input);
        if (input.objectKey.includes("/publication-")) throw new Error("Lost applied close reply");
        return result;
      });
      await expect(stoppedRenderReceipt(storage, reference)).resolves.toBeNull();
      expect(observed).not.toHaveBeenCalled();
      await expect(arbitrateRenderReplacement(storage, id, randomUUID())).rejects.toThrow(
        "no publication fence",
      );
      const decisionId = randomUUID();
      await expect(arbitrateRenderReplacement(storage, reference, decisionId)).resolves.toEqual({
        kind: "closed",
        decisionId,
      });
      await expect(arbitrateRenderReplacement(storage, reference, randomUUID())).resolves.toEqual({
        kind: "closed",
        decisionId,
      });
      const written = observed.mock.calls[0]?.[0];
      expect(written).toMatchObject({
        body: Buffer.from(JSON.stringify({ state: "closed", decisionId })),
        ifAbsent: true,
      });
      await expect(runStoredRenderTask(reference, renderer, storage)).rejects.toThrow("fenced");
      const wrong = {
        ...reference,
        writer: reference.writer && { ...reference.writer, fence: "b".repeat(64) },
      };
      await expect(runStoredRenderTask(wrong, renderer, storage)).rejects.toThrow("writer fence");
      expect(renderer.renderFromAssets).not.toHaveBeenCalled();
      expect(observed).toHaveBeenCalledTimes(2);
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
