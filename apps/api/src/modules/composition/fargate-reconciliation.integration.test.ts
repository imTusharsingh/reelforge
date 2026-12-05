import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FargateRenderTransport,
  renderLaunchWindowMs,
  renderReconciliationWindowMs,
} from "../../render-task/fargate-render.js";
import { reapRenderTasks } from "../../render-task/render-task-reaper.js";
import { runStoredRenderTask } from "../../render-task/stored-render-task.js";
import { sha256Hex } from "../asset/storage/checksum.js";
import { stagingKey } from "../../render-task/render-task-result.js";
import { RunsEvents } from "../runs/runs.events.js";
import {
  RENDER_RECONCILIATION_REQUIRED,
  RENDER_SHUTDOWN_CONFIRMED,
} from "../runs/run-render-stage.js";
import { runsFixture } from "../runs/runs.fixture.js";

import { arn, config, createRun, getLaunch, nextSweep } from "./fargate-reconciliation.fixture.js";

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
        t.runs.events = new RunsEvents(t.store);
        const published = vi.spyOn(t.runs.events, "publish");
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
        const event = await t.db.runEvent.findFirstOrThrow({
          where: { runId: run.id, type: "render_reconciliation_required" },
        });
        expect(published.mock.calls.filter(([sent]) => sent.type === event.type)).toEqual([
          [event],
        ]);
        if (mode === "missing") vi.mocked(Date.now).mockRestore();
        expect(
          await t.db.runRenderTask.findUnique({ where: { attemptId: reference.attemptId } }),
        ).toMatchObject({
          reconciliationBlockedAt: expect.any(Date),
          adoptAfterExpiry: true,
          reapedAt: null,
        });
        const stop = vi.fn();
        const reaperStatus = vi.fn().mockResolvedValueOnce("pending").mockResolvedValue("stopped");
        const sweep = (): ReturnType<typeof reapRenderTasks> =>
          reapRenderTasks(
            t.db,
            () => ({ status: reaperStatus, stop, activeTasks: vi.fn() }),
            t.context.workspaceId,
          );
        await expect(sweep()).resolves.toEqual({ closed: 0, pending: 1 });
        expect(stop).toHaveBeenCalledExactlyOnceWith(config, arn);
        const probes = open.mock.calls.length;
        for (let i = 0; i < 3; i += 1) {
          await expect(t.engine.process(job)).resolves.toBeNull();
          await expect(sweep()).resolves.toEqual({ closed: 0, pending: 0 });
        }
        expect(status).toHaveBeenCalledTimes(mode === "denied" ? 1 : 3);
        expect(open).toHaveBeenCalledTimes(probes);
        await expect(
          t.control.resume({ ...t.context, role: "EDITOR" }, run.id, false, {
            checkOriginalRender: true,
          }),
        ).rejects.toThrow("Workspace owner");
        expect(open).toHaveBeenCalledTimes(probes);
        await expect(
          t.control.resume(t.context, run.id, false, { checkOriginalRender: true }),
        ).rejects.toThrow(
          mode === "denied" ? "Check ECS permissions" : "not been confirmed stopped",
        );
        expect((await t.store.get(t.context, run.id)).pauseReason).toBe(
          RENDER_RECONCILIATION_REQUIRED,
        );

        await runStoredRenderTask(reference, bindings.renderer, t.storage);
        await nextSweep(t.db, reference.attemptId);
        await expect(sweep()).resolves.toEqual({ closed: 1, pending: 0 });
        expect(
          await t.db.runRenderTask.findUnique({ where: { attemptId: reference.attemptId } }),
        ).toMatchObject({
          adoptAfterExpiry: true,
          reapedAt: expect.any(Date),
          cleanupBlockedAt: null,
        });
        vi.stubEnv("RENDER_EXECUTOR", "local");
        vi.stubEnv("LOCAL_STAGED_RENDER", "0");
        await t.control.resume(t.context, run.id, false, { checkOriginalRender: true });
        await t.engine.process(job);
        expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
        expect(await bindings.assembly.artifacts(t.context, run)).toHaveLength(4);
        expect(start).toHaveBeenCalledOnce();
        expect(status).toHaveBeenCalledTimes(mode === "denied" ? 2 : 4);
        expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(1);
        expect(bindings.renderer.renderFromAssets).toHaveBeenCalledOnce();
      },
    );

    it("confirms the stopped exact ARN after a parked emergency stop without authorizing replacement until another owner action", async () => {
      const { t, run, job } = await createRun(fixture);
      const start = vi
        .spyOn(FargateRenderTransport.prototype, "start")
        .mockResolvedValueOnce(arn)
        .mockResolvedValue("arn:aws:ecs:ap-south-1:123456789012:task/test/replacement");
      await expect(t.engine.process(job)).resolves.toBe(15_000);
      const { reference } = getLaunch(start);
      const where = { attemptId: reference.attemptId };
      const denied = Object.assign(new Error("IAM denied"), { name: "AccessDeniedException" });
      const status = vi
        .spyOn(FargateRenderTransport.prototype, "status")
        .mockRejectedValueOnce(denied);
      await expect(t.engine.process(job)).resolves.toBeNull();
      const reaperStatus = vi.fn().mockRejectedValue(denied);
      const cleanup = (): ReturnType<typeof reapRenderTasks> =>
        reapRenderTasks(
          t.db,
          () => ({ status: reaperStatus, stop: vi.fn(), activeTasks: vi.fn() }),
          t.context.workspaceId,
        );
      await expect(cleanup()).resolves.toEqual({ closed: 0, pending: 1 });
      await expect(cleanup()).resolves.toEqual({ closed: 0, pending: 0 });
      expect(reaperStatus).toHaveBeenCalledExactlyOnceWith(config, arn);
      expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
        cleanupBlockedAt: expect.any(Date),
      });

      t.stop.stopped = true;
      await expect(t.control.resume(t.context, run.id)).rejects.toThrow("Run halted");
      expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
        adoptAfterExpiry: false,
        reapedAt: null,
      });
      t.stop.stopped = false;
      await t.control.resume(t.context, run.id);
      await expect(t.engine.process(job)).resolves.toBeNull();
      expect((await t.store.get(t.context, run.id)).pauseReason).toBe(
        RENDER_RECONCILIATION_REQUIRED,
      );
      status.mockResolvedValueOnce("pending").mockResolvedValue("stopped");
      await expect(
        t.control.resume(t.context, run.id, false, { checkOriginalRender: true }),
      ).rejects.toThrow("has not been confirmed stopped");
      expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({ reapedAt: null });
      await t.control.resume(t.context, run.id, false, { checkOriginalRender: true });
      // A retry of the same Check HTTP body still must not retire or authorize another render.
      await t.control.resume(t.context, run.id, false, { checkOriginalRender: true });
      expect((await t.store.get(t.context, run.id)).pauseReason).toBe(
        RENDER_RECONCILIATION_REQUIRED,
      );
      await t.control.resume(t.context, run.id, false, {
        retireOriginalRender: reference.attemptId,
      });
      expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_SHUTDOWN_CONFIRMED);
      expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
        taskArn: arn,
        adoptAfterExpiry: false,
        reapedAt: expect.any(Date),
      });
      await expect(t.engine.process(job)).resolves.toBeNull();
      expect(start).toHaveBeenCalledOnce();
      expect(status.mock.calls).toEqual([
        [config, arn],
        [config, arn],
        [config, arn],
      ]);
      await expect(t.control.resume({ ...t.context, role: "EDITOR" }, run.id)).rejects.toThrow(
        "Workspace owner",
      );

      await expect(t.control.resume(t.context, run.id)).rejects.toThrow("Explicitly authorize");
      await t.control.resume(t.context, run.id, false, {
        replaceStoppedRender: reference.attemptId,
      });
      await expect(t.engine.process(job)).resolves.toBe(15_000);
      expect(start).toHaveBeenCalledTimes(2);
      expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(2);
    });

    it.each(["before check", "before adoption"] as const)(
      "preserves the original hold when the completion pointer remains but the MP4 disappears %s",
      async (mode) => {
        const { t, run, job, bindings } = await createRun(fixture);
        const start = vi.spyOn(FargateRenderTransport.prototype, "start").mockResolvedValue(arn);
        await expect(t.engine.process(job)).resolves.toBe(15_000);
        const { reference } = getLaunch(start);
        vi.spyOn(FargateRenderTransport.prototype, "status").mockRejectedValue(
          Object.assign(new Error("IAM denial"), { name: "AccessDeniedException" }),
        );
        await expect(t.engine.process(job)).resolves.toBeNull();
        await runStoredRenderTask(reference, bindings.renderer, t.storage);
        const sweep = await reapRenderTasks(
          t.db,
          () => ({
            status: vi.fn().mockResolvedValue("stopped"),
            stop: vi.fn(),
            activeTasks: vi.fn(),
          }),
          t.context.workspaceId,
        );
        expect(sweep).toEqual({ closed: 1, pending: 0 });

        if (mode === "before adoption")
          await t.control.resume(t.context, run.id, false, { checkOriginalRender: true });
        const objectKey = stagingKey(run.id, reference.attemptId, sha256Hex(Buffer.from("video")));
        await t.storage.deleteObject({ workspaceId: run.workspaceId, objectKey });
        if (mode === "before check")
          await expect(
            t.control.resume(t.context, run.id, false, { checkOriginalRender: true }),
          ).rejects.toThrow("missing media");
        else await expect(t.engine.process(job)).resolves.toBeNull();
        expect((await t.store.get(t.context, run.id)).pauseReason).toBe(
          RENDER_RECONCILIATION_REQUIRED,
        );
        expect(await bindings.assembly.artifacts(t.context, run)).toHaveLength(0);
        expect(start).toHaveBeenCalledOnce();
        expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(1);
      },
    );

    it("inspects the pinned region and task after the current Fargate launch settings are removed", async () => {
      const { t, job } = await createRun(fixture);
      const start = vi.spyOn(FargateRenderTransport.prototype, "start").mockResolvedValue(arn);
      const status = vi
        .spyOn(FargateRenderTransport.prototype, "status")
        .mockResolvedValue("pending");
      await expect(t.engine.process(job)).resolves.toBe(15_000);
      vi.stubEnv("RENDER_EXECUTOR", "local");
      vi.stubEnv("LOCAL_STAGED_RENDER", "0");
      vi.stubEnv("AWS_REGION", undefined);
      vi.stubEnv("RENDER_FARGATE_CONFIG", undefined);
      await expect(t.engine.process(job)).resolves.toBe(15_000);
      expect(status).toHaveBeenCalledExactlyOnceWith(config, arn);
      expect(start).toHaveBeenCalledOnce();
    });
  },
);
