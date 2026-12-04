import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FargateRenderTransport,
  fargateConfig,
  renderLaunchWindowMs,
} from "../../render-task/fargate-render.js";
import { reapRenderTasks } from "../../render-task/render-task-reaper.js";
import { runStoredRenderTask, taskReference } from "../../render-task/stored-render-task.js";
import { StorageObjectNotFoundError } from "../asset/storage/storage.port.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { runWakeBatch } from "../runs/wake/run-wake-batch.js";
import { WakeQueue } from "../runs/wake/wake-queue.js";
import { json } from "../runs/runs.types.js";
import { readManifest, readReceipt } from "./historical-text-receipt.fixture.js";
import { setupAssembly } from "./media-assembly.fixture.js";
import type { MediaRenderer } from "./media-render.js";

const cue = { text: "Fixture", start: 0, end: 1 };
const result = {
  video: Buffer.from("fixture video"),
  cover: Buffer.from("fixture cover"),
  words: [cue],
  highlights: [null],
  cues: [cue],
  duration: 30,
};

async function setup(fixture: ReturnType<typeof runsFixture>): ReturnType<typeof setupAssembly> {
  const data = await setupAssembly(fixture);
  const { t, run, bindings, plan } = data;
  vi.mocked(bindings.planning.saved).mockResolvedValue({
    ...plan,
    manifest: {
      ...plan.manifest,
      prompts: [
        {
          role: "scriptwriter",
          version: 2,
          templateVersionId: randomUUID(),
          promptSnapshotId: randomUUID(),
          configSnapshotId: randomUUID(),
          fingerprintSha256: "a".repeat(64),
        },
      ],
    },
  });
  await t.store.scoped(t.context).videoRunStep.create({
    data: {
      workspaceId: run.workspaceId,
      runId: run.id,
      key: "ASSEMBLING",
      state: "RUNNING",
      idempotencyKey: `${run.id}:ASSEMBLING:1`,
      input: {},
    },
  });
  return data;
}

function configureFargate(): ReturnType<typeof fargateConfig.parse> {
  const config = {
    cluster: "arn:aws:ecs:ap-south-1:123456789012:cluster/test",
    taskDefinition: "arn:aws:ecs:ap-south-1:123456789012:task-definition/test:3",
    container: "render",
    subnets: ["subnet-aabb0011"],
    securityGroups: ["sg-aabb0011"],
    publicIp: false,
  };
  vi.stubEnv("RENDER_EXECUTOR", "fargate");
  vi.stubEnv("RUN_QUEUE_BACKEND", "outbox");
  vi.stubEnv("STORAGE_DRIVER", "s3");
  vi.stubEnv("AWS_REGION", "ap-south-1");
  vi.stubEnv("RENDER_FARGATE_CONFIG", JSON.stringify(config));
  return config;
}

describe.skipIf(!process.env.DATABASE_URL)("opt-in staged assembly flow", () => {
  const fixture = runsFixture();
  beforeEach(() => vi.stubEnv("LOCAL_STAGED_RENDER", "1"));
  afterEach(() => vi.unstubAllEnvs());

  it("publishes a staged result through the real artifact and budget path and replays without audio spend", async () => {
    const data = await setup(fixture);
    const { t, run, bindings, native } = data;
    const narration = vi.spyOn(native.tts, "submit");
    const music = vi.spyOn(native.music, "submit");
    const render = vi.spyOn(bindings.renderer, "renderFromAssets").mockResolvedValue(result);
    const artifacts = await bindings.assembly.execute(t.context, run, t.brief);
    expect(artifacts.map(({ kind }) => kind)).toEqual(["final", "refs", "captions", "manifest"]);
    const manifest = await readManifest(data, artifacts);
    expect(manifest.durationSeconds).toBe(30);
    expect(manifest.totalCostMinor).toBeGreaterThan(0);
    await expect(bindings.assembly.execute(t.context, run, t.brief)).resolves.toEqual(artifacts);
    expect(render).toHaveBeenCalledTimes(1);
    expect(narration).toHaveBeenCalledTimes(1);
    expect(music).toHaveBeenCalledTimes(1);
    const stage = await t.store.scoped(t.context).videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "ASSEMBLING" },
    });
    expect(stage.input).toMatchObject({ standaloneRender: { consumed: true } });
  });

  it.each(["corrupt", "temporary"] as const)(
    "handles %s staged reads without repurchasing audio",
    async (kind) => {
      const { t, run, bindings, native } = await setup(fixture);
      t.store.useWakeOutbox = true;
      t.runs.queue = new WakeQueue(t.db);
      const narration = vi.spyOn(native.tts, "submit");
      const music = vi.spyOn(native.music, "submit");
      const render = vi.spyOn(bindings.renderer, "renderFromAssets").mockResolvedValue(result);
      const open = t.storage.openObject.bind(t.storage);
      let unavailable = kind === "temporary";
      const storage = vi.spyOn(t.storage, "openObject").mockImplementation(async (input) => {
        if (!input.objectKey.startsWith("render-staging/")) return open(input);
        if (unavailable) {
          unavailable = false;
          throw new Error("temporary storage outage");
        }
        const reader = await open(input);
        return kind === "corrupt"
          ? {
              ...reader,
              read: async (offset, length): Promise<Buffer> =>
                (await reader.read(offset, length)).fill(0),
            }
          : reader;
      });
      try {
        await t.runs.enqueue(t.context, run);
        const wake = await t.db.runWake.findFirstOrThrow({ where: { runId: run.id } });
        const event = {
          Records: [
            {
              messageId: "corrupt-assembly-delivery",
              body: JSON.stringify({ v: 1, workspaceId: t.context.workspaceId, wakeId: wake.id }),
            },
          ],
        };
        const engine = t.engine.process.bind(t.engine);
        const first = await runWakeBatch(t.db, event, engine);
        expect(first.batchItemFailures).toEqual(
          kind === "corrupt" ? [] : [{ itemIdentifier: "corrupt-assembly-delivery" }],
        );
        await expect(runWakeBatch(t.db, event, engine)).resolves.toEqual({ batchItemFailures: [] });
        const saved = await t.store.get(t.context, run.id);
        if (kind === "corrupt") {
          expect(saved.pauseReason).toBe("LOCAL_RENDER_FAILED");
          expect(await bindings.assembly.artifacts(t.context, run)).toHaveLength(0);
          expect(render).toHaveBeenCalledTimes(1);
        } else {
          expect(saved.pauseReason).toBeNull();
          expect(saved.state).toBe("CRITIC");
          expect(await bindings.assembly.artifacts(t.context, run)).toHaveLength(4);
        }
        expect(narration).toHaveBeenCalledTimes(1);
        expect(music).toHaveBeenCalledTimes(1);
      } finally {
        storage.mockRestore();
      }
    },
  );

  it("does not archive a render that finishes after a pause is recorded", async () => {
    const { t, run, bindings } = await setup(fixture);
    const db = t.store.scoped(t.context);
    const render: MediaRenderer["renderFromAssets"] = async () => {
      await t.store.mutate(t.context, run.id, "fixture_pause", async (locked) => {
        await locked.videoRun.updateMany({
          where: { id: run.id },
          data: { pauseReason: "fixture hold" },
        });
        return { value: null, payload: {} };
      });
      return result;
    };
    vi.spyOn(bindings.renderer, "renderFromAssets").mockImplementation(render);
    await expect(bindings.assembly.execute(t.context, run, t.brief)).rejects.toThrow(
      "Required assembly inputs are pending or failed",
    );
    expect(await db.videoRunStep.count({ where: { runId: run.id, key: "local:assembly" } })).toBe(
      0,
    );
  });
  it("rejects a superseded shot and renders the replacement without purchasing audio again", async () => {
    const data = await setup(fixture);
    const { t, run, bindings, native, plan } = data;
    const narration = vi.spyOn(native.tts, "submit");
    const music = vi.spyOn(native.music, "submit");
    const staged = vi.spyOn(bindings.renderer, "renderFromAssets").mockResolvedValue(result);
    staged.mockImplementationOnce(async (): ReturnType<MediaRenderer["renderFromAssets"]> => {
      const key = `shot-${plan.manifest.shots[0]!.ordinal}`;
      const artifact = await t.artifacts.put(
        t.context,
        "clips",
        Buffer.from("replacement"),
        "video/mp4",
      );
      await t.store.mutate(t.context, run.id, "fixture_reshoot", async (db) => {
        const prior = await db.videoRunStep.findFirstOrThrow({ where: { runId: run.id, key } });
        const receipt = {
          ...readReceipt(prior.output),
          providerJobId: "replacement-job",
          objectKey: artifact.objectKey,
          checksumSha256: artifact.checksumSha256,
        };
        await db.videoRunStep.create({
          data: {
            workspaceId: run.workspaceId,
            runId: run.id,
            key,
            attempt: 2,
            state: "SUCCEEDED",
            idempotencyKey: `${run.id}:${key}:replacement`,
            providerId: receipt.providerId,
            providerJobId: receipt.providerJobId,
            input: {},
            output: json({ receipt, storageArtifacts: [artifact] }),
          },
        });
        return { value: null, payload: {} };
      });
      return result;
    });
    await expect(bindings.assembly.execute(t.context, run, t.brief)).rejects.toMatchObject({
      delay: 0,
    });
    const artifacts = await bindings.assembly.execute(t.context, run, t.brief);
    const manifest = await readManifest(data, artifacts);
    expect(manifest.receipts.some((receipt) => receipt.providerJobId === "replacement-job")).toBe(
      true,
    );
    expect(narration).toHaveBeenCalledTimes(1);
    expect(music).toHaveBeenCalledTimes(1);
  });
  it("reaches critic after one durable assembly delivery without Redis or duplicate audio", async () => {
    const { t, run, bindings, native } = await setup(fixture);
    t.store.useWakeOutbox = true;
    t.runs.queue = new WakeQueue(t.db);
    const narration = vi.spyOn(native.tts, "submit");
    const music = vi.spyOn(native.music, "submit");
    vi.spyOn(bindings.renderer, "renderFromAssets").mockResolvedValue(result);
    await t.runs.enqueue(t.context, run);
    const where = { workspaceId: t.context.workspaceId, runId: run.id };
    const wake = await t.db.runWake.findFirstOrThrow({ where });
    const event = {
      Records: [
        {
          messageId: "assembly-delivery",
          body: JSON.stringify({ v: 1, workspaceId: where.workspaceId, wakeId: wake.id }),
        },
      ],
    };
    const engine = t.engine.process.bind(t.engine);
    await expect(runWakeBatch(t.db, event, engine)).resolves.toEqual({ batchItemFailures: [] });
    await expect(runWakeBatch(t.db, event, engine)).resolves.toEqual({ batchItemFailures: [] });
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    expect(await bindings.assembly.artifacts(t.context, run)).toHaveLength(4);
    const next = await t.db.runWake.findMany({ where: { ...where, completedAt: null } });
    expect(next).toHaveLength(1);
    expect(next[0]?.job).toMatchObject({ stage: "CRITIC" });
    expect(narration).toHaveBeenCalledTimes(1);
    expect(music).toHaveBeenCalledTimes(1);
  });
  it.each(["ECS status", "reaper"])(
    "adopts the original completion written across the launch deadline during %s",
    async (observer) => {
      const { t, run, bindings } = await setup(fixture);
      configureFargate();
      const start = vi
        .spyOn(FargateRenderTransport.prototype, "start")
        .mockResolvedValue("arn:aws:ecs:ap-south-1:123456789012:task/test/aabb");
      const status = vi
        .spyOn(FargateRenderTransport.prototype, "status")
        .mockResolvedValue("pending");
      const render = vi.spyOn(bindings.renderer, "renderFromAssets").mockResolvedValue(result);
      const now = vi.spyOn(Date, "now");
      let restoreRead: (() => void) | undefined;
      try {
        const execute = (): ReturnType<typeof bindings.assembly.execute> =>
          bindings.assembly.execute(t.context, run, t.brief);
        await expect(execute()).rejects.toMatchObject({ delay: 15_000 });
        const admission = start.mock.calls[0]?.[0] as { reference: unknown; admittedAt: string };
        const reference = taskReference.parse(admission.reference);
        now.mockReturnValue(Date.parse(admission.admittedAt) + renderLaunchWindowMs + 1);
        await expect(execute()).rejects.toMatchObject({ delay: 120_000 });
        expect(status).toHaveBeenCalledOnce();

        const finish = async (): Promise<"stopped"> => {
          await runStoredRenderTask(reference, bindings.renderer, t.storage);
          return "stopped";
        };
        if (observer === "ECS status") status.mockImplementationOnce(finish);
        else {
          await t.db.runRenderTask.update({
            where: { attemptId: reference.attemptId },
            data: { reapAfter: new Date(0) },
          });
          const open = t.storage.openObject.bind(t.storage);
          const read = vi.spyOn(t.storage, "openObject").mockImplementation(async (input) => {
            try {
              return await open(input);
            } catch (error) {
              if (
                error instanceof StorageObjectNotFoundError &&
                input.objectKey.includes("/completion-")
              ) {
                read.mockRestore();
                await finish();
                await expect(
                  reapRenderTasks(
                    t.db,
                    () => ({
                      status: vi.fn().mockResolvedValue("stopped"),
                      stop: vi.fn(),
                      activeTasks: vi.fn(),
                    }),
                    t.context.workspaceId,
                  ),
                ).resolves.toEqual({ closed: 1, pending: 0 });
              }
              throw error;
            }
          });
          restoreRead = (): void => {
            read.mockRestore();
          };
        }
        const artifacts = await execute();
        expect(artifacts).toHaveLength(4);
        expect(start).toHaveBeenCalledOnce();
        expect(render).toHaveBeenCalledOnce();
        expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(1);
      } finally {
        now.mockRestore();
        start.mockRestore();
        status.mockRestore();
        restoreRead?.();
        render.mockRestore();
      }
    },
  );

  it("recovers an ambiguous Fargate launch with the same pinned request, then adopts the worker output", async () => {
    const { t, run, bindings, native } = await setup(fixture);
    const config = configureFargate();
    const start = vi
      .spyOn(FargateRenderTransport.prototype, "start")
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValue("arn:aws:ecs:ap-south-1:123456789012:task/test/aabb");
    const status = vi
      .spyOn(FargateRenderTransport.prototype, "status")
      .mockResolvedValue("pending");
    const narration = vi.spyOn(native.tts, "submit");
    const music = vi.spyOn(native.music, "submit");
    const render = vi.spyOn(bindings.renderer, "renderFromAssets").mockResolvedValue(result);
    try {
      await expect(bindings.assembly.execute(t.context, run, t.brief)).rejects.toMatchObject({
        delay: 15_000,
      });
      vi.stubEnv(
        "RENDER_FARGATE_CONFIG",
        JSON.stringify({ ...config, taskDefinition: config.taskDefinition.replace(":3", ":4") }),
      );
      await expect(bindings.assembly.execute(t.context, run, t.brief)).rejects.toMatchObject({
        delay: 15_000,
      });
      await expect(bindings.assembly.execute(t.context, run, t.brief)).rejects.toMatchObject({
        delay: 15_000,
      });
      expect(start).toHaveBeenCalledTimes(2);
      expect(start.mock.calls[1]).toEqual(start.mock.calls[0]);
      expect(status).toHaveBeenCalledTimes(1);
      expect(render).not.toHaveBeenCalled();
      const reference = taskReference.parse(
        (start.mock.calls[0]?.[0] as { reference: unknown }).reference,
      );
      await runStoredRenderTask(reference, bindings.renderer, t.storage);
      const artifacts = await bindings.assembly.execute(t.context, run, t.brief);
      expect(artifacts).toHaveLength(4);
      expect(narration).toHaveBeenCalledTimes(1);
      expect(music).toHaveBeenCalledTimes(1);
    } finally {
      start.mockRestore();
      status.mockRestore();
    }
  });
});
