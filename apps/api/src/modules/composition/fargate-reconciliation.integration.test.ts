import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  FargateRenderTransport,
  renderLaunchWindowMs,
  renderReconciliationWindowMs,
} from "../../render-task/fargate-render.js";
import { reapRenderTasks } from "../../render-task/render-task-reaper.js";
import { runStoredRenderTask, taskReference } from "../../render-task/stored-render-task.js";
import { RENDER_RECONCILIATION_REQUIRED } from "../runs/run-render-stage.js";
import { runsFixture } from "../runs/runs.fixture.js";
import type { Database } from "../runs/runs.types.js";
import { setupAssembly } from "./media-assembly.fixture.js";

const arn = "arn:aws:ecs:ap-south-1:123456789012:task/test/aabb";
const config = {
  cluster: "arn:aws:ecs:ap-south-1:123456789012:cluster/test",
  taskDefinition: "arn:aws:ecs:ap-south-1:123456789012:task-definition/test:3",
  container: "render",
  subnets: ["subnet-aabb0011"],
  securityGroups: ["sg-aabb0011"],
  publicIp: false,
};

async function createRun(
  fixture: ReturnType<typeof runsFixture>,
): ReturnType<typeof setupAssembly> {
  vi.stubEnv("RENDER_EXECUTOR", "fargate");
  vi.stubEnv("RUN_QUEUE_BACKEND", "outbox");
  vi.stubEnv("STORAGE_DRIVER", "s3");
  vi.stubEnv("AWS_REGION", "ap-south-1");
  vi.stubEnv("RENDER_FARGATE_CONFIG", JSON.stringify(config));
  const data = await setupAssembly(fixture);
  const { t, run, plan, bindings } = data;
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
          fingerprintSha256: "b".repeat(64),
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
  const cue = { text: "Fixture", start: 0, end: 1 };
  vi.spyOn(bindings.renderer, "renderFromAssets").mockResolvedValue({
    video: Buffer.from("video"),
    cover: Buffer.from("cover"),
    words: [cue],
    highlights: [null],
    cues: [cue],
    duration: 30,
  });
  return data;
}

async function nextSweep(db: Database, attemptId: string): Promise<void> {
  await db.$executeRaw`UPDATE run_render_tasks SET next_reap_at = clock_timestamp() WHERE attempt_id = ${attemptId}::uuid`;
}

function getLaunch(start: MockInstance<FargateRenderTransport["start"]>): {
  reference: ReturnType<typeof taskReference.parse>;
  admittedAt: number;
} {
  const request = start.mock.calls[0]?.[0] as { reference: unknown; admittedAt: string };
  return {
    reference: taskReference.parse(request.reference),
    admittedAt: Date.parse(request.admittedAt),
  };
}

describe.skipIf(!process.env.DATABASE_URL)(
  "ECS render reconciliation with original staged media",
  () => {
    const fixture = runsFixture();
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it("journals a lost launch acknowledgment before stopping, waits through an empty listing, then adopts the original receipt", async () => {
      const { t, run, job, bindings } = await createRun(fixture);
      const start = vi
        .spyOn(FargateRenderTransport.prototype, "start")
        .mockRejectedValue(new Error("ACK lost"));
      await expect(t.engine.process(job)).resolves.toBe(15_000);
      const { reference } = getLaunch(start);
      const where = { attemptId: reference.attemptId };
      expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({ taskArn: null });
      await t.db.runRenderTask.update({ where, data: { reapAfter: new Date(Date.now() - 1_000) } });
      const status = vi.fn<FargateRenderTransport["status"]>().mockResolvedValue("pending");
      const activeTasks = vi
        .fn<FargateRenderTransport["activeTasks"]>()
        .mockResolvedValueOnce([arn])
        .mockResolvedValue([]);
      const stop = vi.fn<FargateRenderTransport["stop"]>().mockImplementation(async () => {
        expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
          taskArn: arn,
          reapedAt: null,
        });
      });
      const sweep = (): ReturnType<typeof reapRenderTasks> =>
        reapRenderTasks(t.db, () => ({ status, stop, activeTasks }), t.context.workspaceId);
      await expect(sweep()).resolves.toEqual({ closed: 0, pending: 1 });
      await nextSweep(t.db, reference.attemptId);
      await expect(sweep()).resolves.toEqual({ closed: 0, pending: 1 });
      expect(activeTasks).toHaveBeenCalledOnce();
      expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
        taskArn: arn,
        reapedAt: null,
      });
      await expect(t.engine.process(job)).resolves.toBe(120_000);
      expect((await t.store.get(t.context, run.id)).pauseReason).toBeNull();
      await runStoredRenderTask(reference, bindings.renderer, t.storage);
      status.mockResolvedValue("stopped");
      await nextSweep(t.db, reference.attemptId);
      await expect(sweep()).resolves.toEqual({ closed: 1, pending: 0 });
      await t.engine.process(job);
      expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
      expect(await bindings.assembly.artifacts(t.context, run)).toHaveLength(4);
      expect(start).toHaveBeenCalledOnce();
      expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(1);
    });

    it.each(["denied", "missing"] as const)(
      "parks %s ECS status with bounded automatic requests and allows only owner adoption of the saved result",
      async (mode) => {
        const { t, run, job, bindings } = await createRun(fixture);
        const start = vi.spyOn(FargateRenderTransport.prototype, "start").mockResolvedValue(arn);
        await expect(t.engine.process(job)).resolves.toBe(15_000);
        const { reference, admittedAt } = getLaunch(start);
        const status = vi
          .spyOn(FargateRenderTransport.prototype, "status")
          .mockResolvedValue("unknown");
        const open = vi.spyOn(t.storage, "openObject");
        if (mode === "denied") {
          status.mockRejectedValue(
            Object.assign(new Error("IAM denied"), { name: "AccessDeniedException" }),
          );
        } else {
          const now = vi.spyOn(Date, "now");
          for (const delta of [1, 121_000]) {
            now.mockReturnValue(admittedAt + renderLaunchWindowMs + delta);
            await expect(t.engine.process(job)).resolves.toBe(120_000);
          }
          now.mockReturnValue(admittedAt + renderLaunchWindowMs + renderReconciliationWindowMs);
        }
        await expect(t.engine.process(job)).resolves.toBeNull();
        expect(await t.store.get(t.context, run.id)).toMatchObject({
          state: "ASSEMBLING",
          pauseReason: RENDER_RECONCILIATION_REQUIRED,
        });
        expect(
          await t.db.runRenderTask.findUnique({ where: { attemptId: reference.attemptId } }),
        ).toMatchObject({
          reconciliationBlockedAt: expect.any(Date),
          adoptAfterExpiry: true,
          reapedAt: null,
        });
        const probes = open.mock.calls.length;
        for (let i = 0; i < 3; i += 1) {
          await expect(t.engine.process(job)).resolves.toBeNull();
          const fallback = vi.fn();
          await expect(reapRenderTasks(t.db, fallback, t.context.workspaceId)).resolves.toEqual({
            closed: 0,
            pending: 0,
          });
          expect(fallback).not.toHaveBeenCalled();
        }
        expect(status).toHaveBeenCalledTimes(mode === "denied" ? 1 : 3);
        expect(open).toHaveBeenCalledTimes(probes);
        await expect(t.control.resume({ ...t.context, role: "EDITOR" }, run.id)).rejects.toThrow(
          "Workspace owner",
        );
        expect(open).toHaveBeenCalledTimes(probes);
        await expect(t.control.resume(t.context, run.id)).rejects.toThrow(
          "No saved completion yet",
        );
        expect((await t.store.get(t.context, run.id)).pauseReason).toBe(
          RENDER_RECONCILIATION_REQUIRED,
        );

        await runStoredRenderTask(reference, bindings.renderer, t.storage);
        vi.stubEnv("RENDER_EXECUTOR", "local");
        vi.stubEnv("LOCAL_STAGED_RENDER", "0");
        await t.control.resume(t.context, run.id);
        await t.engine.process(job);
        expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
        expect(await bindings.assembly.artifacts(t.context, run)).toHaveLength(4);
        expect(start).toHaveBeenCalledOnce();
        expect(status).toHaveBeenCalledTimes(mode === "denied" ? 1 : 3);
        expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(1);
        expect(bindings.renderer.renderFromAssets).toHaveBeenCalledOnce();
      },
    );
  },
);
