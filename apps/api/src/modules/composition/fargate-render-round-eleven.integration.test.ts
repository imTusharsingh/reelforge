import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FargateRenderTransport } from "../../render-task/fargate-render.js";
import { AssemblyInterrupted } from "../orchestration/video-run.handlers.js";
import { AuditService } from "../admin/audit.service.js";
import { EmergencyStopService } from "../admin/emergency-stop.service.js";
import { reapRenderTasks } from "../../render-task/render-task-reaper.js";
import { parseStoredRenderInvocation } from "../../render-task/render-task-protocol.js";
import { runStoredRenderTask } from "../../render-task/stored-render-task.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { config, createRun, fakeEcs } from "./fargate-reconciliation.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("Fargate render round-eleven recovery", () => {
  const fixture = runsFixture();
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function launchedAndRendered(): Promise<
    Awaited<ReturnType<typeof createRun>> & { ecs: ReturnType<typeof fakeEcs> }
  > {
    const setup = await createRun(fixture);
    const ecs = fakeEcs();
    await setup.t.engine.process(setup.job);
    expect(ecs.deliveries).toHaveLength(1);
    const reference = parseStoredRenderInvocation(
      ecs.deliveries[0]!.overrides!.containerOverrides![0]!.command!.slice(2),
    );
    await runStoredRenderTask(reference, setup.bindings.renderer, setup.t.storage);
    ecs.tasks.get(reference.attemptId)!.stopped = true;
    return { ...setup, ecs };
  }

  async function setSpend(
    t: Awaited<ReturnType<typeof createRun>>["t"],
    runId: string,
    spentMinor: number,
  ): Promise<void> {
    const { id, hardCapMinor } = await t.db.budgetEnvelope.findFirstOrThrow({ where: { runId } });
    await t.db.budgetEnvelope.update({
      where: { id },
      data: { spentMinor, reservedMinor: 0, overageMinor: Math.max(0, spentMinor - hardCapMinor) },
    });
  }

  it("adopts an accepted, paid render after a credit settles above a lower approved cap", async () => {
    const { t, run, job, ecs, bindings } = await launchedAndRendered();
    const current = await t.db.videoRun.findUniqueOrThrow({ where: { id: run.id } });
    await t.db.videoRun.update({
      where: { id: run.id },
      data: { inputSnapshot: { ...(current.inputSnapshot as object), approvedMaxMinor: 550 } },
    });
    // A late bill pushes the run past the delivery ceiling while the original output waits.
    await setSpend(t, run.id, 801);
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe("ASSEMBLY_BUDGET_OVERRUN");
    expect(
      await t.db.videoRunStep.findFirst({ where: { runId: run.id, key: "ASSEMBLING" } }),
    ).toMatchObject({ state: "RUNNING" });
    // A credit brings the settled total to 551¢: within the delivery limit, above the 550¢ approval.
    await setSpend(t, run.id, 551);
    await t.control.resume(t.context, run.id);
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    expect(ecs.deliveries).toHaveLength(1);
    expect(bindings.renderer.renderFromAssets).toHaveBeenCalledOnce();
  });

  it("still refuses a resume that would need a new paid dispatch above the approved cap", async () => {
    const setup = await createRun(fixture);
    const { t, run, job } = setup;
    const ecs = fakeEcs();
    const current = await t.db.videoRun.findUniqueOrThrow({ where: { id: run.id } });
    await t.db.videoRun.update({
      where: { id: run.id },
      data: { inputSnapshot: { ...(current.inputSnapshot as object), approvedMaxMinor: 550 } },
    });
    await setSpend(t, run.id, 801);
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe("ASSEMBLY_BUDGET_OVERRUN");
    await setSpend(t, run.id, 551);
    await expect(t.control.resume(t.context, run.id)).rejects.toThrow(
      /Reconcile the final charges/u,
    );
    expect(ecs.deliveries).toHaveLength(0);
  });

  it("holds retained inputs on a writer mismatch and finishes the same run after a v2 redeploy", async () => {
    const { t, run, job, bindings } = await createRun(fixture);
    const ecs = fakeEcs();
    vi.stubEnv(
      "RENDER_FARGATE_CONFIG",
      JSON.stringify({ ...config, writer: { ...config.writer, protocol: "handoff-v1" } }),
    );
    for (let pass = 0; pass < 3; pass += 1) await t.engine.process(job);
    expect(ecs.deliveries).toHaveLength(0);
    expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(0);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe(
      "RENDER_WRITER_UPGRADE_REQUIRED",
    );
    expect(
      await t.db.videoRunStep.findFirst({ where: { runId: run.id, key: "ASSEMBLING" } }),
    ).toMatchObject({ state: "RUNNING" });
    // Resuming before the redeploy re-verifies the writer and keeps the same hold.
    await t.control.resume(t.context, run.id);
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe(
      "RENDER_WRITER_UPGRADE_REQUIRED",
    );
    expect(ecs.deliveries).toHaveLength(0);
    vi.stubEnv("RENDER_FARGATE_CONFIG", JSON.stringify(config));
    await t.control.resume(t.context, run.id);
    await t.engine.process(job);
    expect(ecs.deliveries).toHaveLength(1);
    const reference = parseStoredRenderInvocation(
      ecs.deliveries[0]!.overrides!.containerOverrides![0]!.command!.slice(2),
    );
    await runStoredRenderTask(reference, bindings.renderer, t.storage);
    ecs.tasks.get(reference.attemptId)!.stopped = true;
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    expect(ecs.deliveries).toHaveLength(1);
    expect(bindings.renderer.renderFromAssets).toHaveBeenCalledOnce();
  });

  it("rotates a never-permitted claim reaped during a cleared emergency stop", async () => {
    const { t, run, job, bindings } = await createRun(fixture);
    const ecs = fakeEcs();
    const stops = new EmergencyStopService(t.db, new AuditService(t.db));
    const put = t.storage.putObject.bind(t.storage);
    let stopped = false;
    vi.spyOn(t.storage, "putObject").mockImplementation(async (input) => {
      if (!stopped && /\/input-[^/]+\.json$/u.test(input.objectKey)) {
        stopped = true;
        await stops.set(t.context, { scope: "WORKSPACE", active: true, reason: "Test stop" });
        t.stop.stopped = true;
      }
      return put(input);
    });
    await expect(t.engine.process(job)).rejects.toThrow(/halted at step boundary/u);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe("EMERGENCY_STOP");
    const original = await t.db.runRenderTask.findFirstOrThrow({ where: { runId: run.id } });
    expect(original).toMatchObject({
      dispatchAuthorized: false,
      taskArn: null,
      stopRequestedAt: expect.any(Date),
    });
    const transport = vi.fn(() => {
      throw new Error("Unexpected ECS probe");
    });
    await expect(reapRenderTasks(t.db, transport, t.context.workspaceId)).resolves.toEqual({
      closed: 1,
      pending: 0,
    });
    expect(
      await t.db.runRenderTask.findUnique({ where: { attemptId: original.attemptId } }),
    ).toMatchObject({ reapedAt: expect.any(Date), dispatchAuthorized: false, taskArn: null });
    await stops.set(t.context, { scope: "WORKSPACE", active: false, reason: "Cleared" });
    t.stop.stopped = false;
    await t.control.resume(t.context, run.id);
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBeNull();
    expect(ecs.deliveries).toHaveLength(1);
    expect(ecs.deliveries[0]?.clientToken).not.toBe(original.attemptId);
    const reference = parseStoredRenderInvocation(
      ecs.deliveries[0]!.overrides!.containerOverrides![0]!.command!.slice(2),
    );
    await runStoredRenderTask(reference, bindings.renderer, t.storage);
    ecs.tasks.get(reference.attemptId)!.stopped = true;
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    expect(ecs.deliveries).toHaveLength(1);
  });

  async function rollbackPreflight(
    t: Awaited<ReturnType<typeof createRun>>["t"],
  ): Promise<{ run_id: string; reason: string }[]> {
    const sql = await readFile(
      new URL("../../../../../infra/render-rollback-preflight.sql", import.meta.url),
      "utf8",
    );
    return t.db.$queryRawUnsafe(sql);
  }

  it("blocks rollback while an adopted final uses run-scoped output keys", async () => {
    const { t, run, job } = await launchedAndRendered();
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    const rows = await rollbackPreflight(t);
    expect(rows).toContainEqual(
      expect.objectContaining({ run_id: run.id, reason: "run-scoped-media" }),
    );
    expect(rows).not.toContainEqual(
      expect.objectContaining({ run_id: run.id, reason: "unconsumed-ecs-claim" }),
    );
  });

  it("blocks rollback while a paid retained input awaits its first admission", async () => {
    const { t, run, job } = await createRun(fixture);
    const ecs = fakeEcs();
    vi.spyOn(FargateRenderTransport.prototype, "verifyWriter").mockRejectedValueOnce(
      new AssemblyInterrupted(0),
    );
    await t.engine.process(job);
    expect(ecs.deliveries).toHaveLength(0);
    expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(0);
    expect(await rollbackPreflight(t)).toContainEqual(
      expect.objectContaining({ run_id: run.id, reason: "run-scoped-media" }),
    );
  });

  it.each([true, false])(
    "reports a budget-held run pinning draft sources before cutover (legacy inputs: %s)",
    async (legacy) => {
      const { t, run, job } = await createRun(fixture, legacy);
      const ecs = fakeEcs();
      await setSpend(t, run.id, 801);
      await t.engine.process(job);
      expect(ecs.deliveries).toHaveLength(0);
      expect((await t.store.get(t.context, run.id)).pauseReason).toBe("ASSEMBLY_BUDGET_OVERRUN");
      const shot = await t.db.videoRunStep.findFirstOrThrow({
        where: { runId: run.id, key: "shot-0", state: "SUCCEEDED" },
      });
      expect(JSON.stringify(shot.output).includes('"runs/draft/')).toBe(legacy);
      const sql = await readFile(
        new URL("../../../../../infra/render-cutover-preflight.sql", import.meta.url),
        "utf8",
      );
      const rows = await t.db.$queryRawUnsafe<{ run_id: string; key: string }[]>(sql);
      const pinned = rows.filter((row) => row.run_id === run.id);
      if (legacy) expect(pinned).toContainEqual(expect.objectContaining({ key: "shot-0" }));
      else expect(pinned).toEqual([]);
    },
  );
});
