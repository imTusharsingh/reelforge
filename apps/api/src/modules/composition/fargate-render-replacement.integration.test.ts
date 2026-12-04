import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FargateRenderTransport } from "../../render-task/fargate-render.js";
import { reapRenderTasks } from "../../render-task/render-task-reaper.js";
import { runStoredRenderTask } from "../../render-task/stored-render-task.js";
import {
  RENDER_RECONCILIATION_REQUIRED,
  RENDER_SHUTDOWN_CONFIRMED,
} from "../runs/run-render-stage.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { arn, config, createRun, getLaunch } from "./fargate-reconciliation.fixture.js";

const accessDenied = (): Error =>
  Object.assign(new Error("IAM denied"), { name: "AccessDeniedException" });
const replacementArn = "arn:aws:ecs:ap-south-1:123456789012:task/test/ccdd";
const check = { checkOriginalRender: true } as const;
const retire = { retireOriginalRender: true } as const;

describe.skipIf(!process.env.DATABASE_URL)("explicit ECS replacement recovery", () => {
  const fixture = runsFixture();
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(["no output", "transient storage", "verified original"] as const)(
    "makes retirement after proven shutdown safe with %s",
    async (mode) => {
      const { t, run, job, bindings } = await createRun(fixture);
      const start = vi
        .spyOn(FargateRenderTransport.prototype, "start")
        .mockResolvedValueOnce(arn)
        .mockResolvedValue(replacementArn);
      const status = vi
        .spyOn(FargateRenderTransport.prototype, "status")
        .mockRejectedValue(accessDenied());
      await expect(t.engine.process(job)).resolves.toBe(15_000);
      const { reference } = getLaunch(start);
      const where = { attemptId: reference.attemptId };
      await expect(t.engine.process(job)).resolves.toBeNull();
      if (mode === "verified original")
        await runStoredRenderTask(reference, bindings.renderer, t.storage);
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
      expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
        adoptAfterExpiry: true,
        reapedAt: expect.any(Date),
        replacementAuthorizedActorId: null,
      });
      if (mode === "transient storage") {
        vi.spyOn(t.storage, "openObject").mockRejectedValueOnce(
          new Error("Storage network interruption"),
        );
        await expect(t.control.resume(t.context, run.id, false, retire)).rejects.toThrow(
          "Check storage access",
        );
      } else if (mode === "verified original") {
        await expect(t.control.resume(t.context, run.id, false, retire)).rejects.toThrow(
          "adopt it instead",
        );
      } else {
        await expect(t.control.resume(t.context, run.id, false, check)).rejects.toThrow(
          "No saved completion",
        );
        await t.control.resume(t.context, run.id, false, retire);
        expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_SHUTDOWN_CONFIRMED);
        expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
          adoptAfterExpiry: false,
          replacementAuthorizedActorId: null,
        });
        await expect(t.engine.process(job)).resolves.toBeNull();
        expect(start).toHaveBeenCalledOnce();
        await t.control.resume(t.context, run.id, false, {
          replaceStoppedRender: reference.attemptId,
        });
        expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
          replacementAuthorizedActorId: t.context.userId,
        });
        await expect(t.engine.process(job)).resolves.toBe(15_000);
        expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
          replacementAuthorizedActorId: null,
        });
        expect(start).toHaveBeenCalledTimes(2);
        expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(2);
        return;
      }
      expect((await t.store.get(t.context, run.id)).pauseReason).toBe(
        RENDER_RECONCILIATION_REQUIRED,
      );
      expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
        adoptAfterExpiry: true,
        replacementAuthorizedActorId: null,
      });
      expect(start).toHaveBeenCalledOnce();
      expect(status).toHaveBeenCalledOnce();
    },
  );

  it("requires exact owner authority even when cleanup wins before an editor resumes an emergency-stopped run", async () => {
    const { t, run, job } = await createRun(fixture);
    const start = vi
      .spyOn(FargateRenderTransport.prototype, "start")
      .mockResolvedValueOnce(arn)
      .mockResolvedValue(replacementArn);
    const status = vi
      .spyOn(FargateRenderTransport.prototype, "status")
      .mockRejectedValue(accessDenied());
    await expect(t.engine.process(job)).resolves.toBe(15_000);
    const { reference } = getLaunch(start);
    await expect(t.engine.process(job)).resolves.toBeNull();
    t.stop.stopped = true;
    await expect(t.control.resume(t.context, run.id)).rejects.toThrow("Run halted");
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
    t.stop.stopped = false;
    const editor = { ...t.context, role: "EDITOR" as const };
    await t.control.resume(editor, run.id);
    await expect(t.engine.process(job)).resolves.toBeNull();
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_RECONCILIATION_REQUIRED);
    await t.control.resume(t.context, run.id, false, check);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_SHUTDOWN_CONFIRMED);
    await expect(t.control.resume(t.context, run.id)).rejects.toThrow("Explicitly authorize");
    await expect(t.control.resume(editor, run.id)).rejects.toThrow("Workspace owner");
    await t.control.resume(t.context, run.id, false, check);
    const replace = { replaceStoppedRender: reference.attemptId };
    await expect(t.control.resume(editor, run.id, false, replace)).rejects.toThrow(
      "Workspace owner",
    );
    await expect(
      t.control.resume(t.context, run.id, false, { replaceStoppedRender: randomUUID() }),
    ).rejects.toThrow("exact");
    await expect(t.engine.process(job)).resolves.toBeNull();
    expect(start).toHaveBeenCalledOnce();
    expect(status).toHaveBeenCalledOnce();
    await t.control.resume(t.context, run.id, false, replace);
    t.stop.stopped = true;
    await expect(t.engine.process(job)).rejects.toThrow("Run halted");
    expect(
      await t.db.runRenderTask.findUnique({ where: { attemptId: reference.attemptId } }),
    ).toMatchObject({
      replacementAuthorizedActorId: null,
    });
    t.stop.stopped = false;
    await t.control.resume(editor, run.id);
    await expect(t.engine.process(job)).resolves.toBeNull();
    expect(start).toHaveBeenCalledOnce();
    await t.control.resume(t.context, run.id, false, check);
    await t.control.resume(t.context, run.id, false, replace);
    await expect(t.engine.process(job)).resolves.toBe(15_000);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("rediscovers one original lost ACK when permissions recover and fences missing or ambiguous ARN matches", async () => {
    const { t, run, job } = await createRun(fixture);
    const start = vi
      .spyOn(FargateRenderTransport.prototype, "start")
      .mockRejectedValue(new Error("Lost ACK"));
    await expect(t.engine.process(job)).resolves.toBe(15_000);
    const { reference } = getLaunch(start);
    const where = { attemptId: reference.attemptId };
    await t.db.runRenderTask.update({ where, data: { reapAfter: new Date(Date.now() - 1000) } });
    await expect(
      reapRenderTasks(
        t.db,
        () => ({
          status: vi.fn(),
          stop: vi.fn(),
          activeTasks: vi.fn().mockRejectedValue(accessDenied()),
        }),
        t.context.workspaceId,
      ),
    ).resolves.toEqual({ closed: 0, pending: 1 });
    await expect(t.engine.process(job)).resolves.toBeNull();
    expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
      taskArn: null,
      cleanupBlockedAt: expect.any(Date),
    });
    t.stop.stopped = true;
    await expect(t.control.resume(t.context, run.id)).rejects.toThrow("Run halted");
    t.stop.stopped = false;
    await t.control.resume(t.context, run.id);
    await expect(t.engine.process(job)).resolves.toBeNull();

    const discover = vi
      .spyOn(FargateRenderTransport.prototype, "activeTasks")
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([arn, replacementArn])
      .mockResolvedValueOnce([arn]);
    const status = vi
      .spyOn(FargateRenderTransport.prototype, "status")
      .mockResolvedValueOnce("pending")
      .mockResolvedValue("stopped");
    for (let i = 0; i < 2; i += 1) {
      await expect(t.control.resume(t.context, run.id, false, check)).rejects.toThrow(
        "exactly one",
      );
      expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
        taskArn: null,
        reapedAt: null,
      });
    }
    expect(status).not.toHaveBeenCalled();
    await expect(t.control.resume(t.context, run.id, false, check)).rejects.toThrow(
      "has not been confirmed",
    );
    expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
      taskArn: arn,
      reapedAt: null,
      cleanupBlockedAt: null,
    });
    const stop = vi.fn();
    await expect(
      reapRenderTasks(
        t.db,
        () => ({
          status: vi.fn().mockResolvedValue("pending"),
          stop,
          activeTasks: vi.fn(),
        }),
        t.context.workspaceId,
      ),
    ).resolves.toEqual({ closed: 0, pending: 1 });
    expect(stop).toHaveBeenCalledExactlyOnceWith(config, arn);
    await t.control.resume(t.context, run.id, false, check);
    expect(discover.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [config, reference.attemptId]),
    );
    expect(status.mock.calls).toEqual([
      [config, arn],
      [config, arn],
    ]);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_SHUTDOWN_CONFIRMED);
    await expect(t.engine.process(job)).resolves.toBeNull();
    expect(start).toHaveBeenCalledOnce();
  });
});
