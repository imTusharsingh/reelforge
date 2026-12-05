import {
  historicalTextFixture,
  importHistoricalBooking,
} from "./historical-text-receipt.fixture.js";
import { AuditService } from "../admin/audit.service.js";
import { EmergencyStopService } from "../admin/emergency-stop.service.js";
import { reapRenderTasks } from "../../render-task/render-task-reaper.js";
import { DescribeTaskDefinitionCommand } from "@aws-sdk/client-ecs";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { FargateRenderTransport } from "../../render-task/fargate-render.js";
import * as claims from "../../render-task/run-render-claim.js";
import { runStoredRenderTask } from "../../render-task/stored-render-task.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { createRun, getLaunch, arn, fakeEcs } from "./fargate-reconciliation.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("render dispatch and delivery budget", () => {
  const fixture = runsFixture();
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function launched(): Promise<
    Awaited<ReturnType<typeof createRun>> & {
      start: MockInstance<FargateRenderTransport["start"]>;
      status: MockInstance<FargateRenderTransport["status"]>;
      reference: ReturnType<typeof getLaunch>["reference"];
    }
  > {
    const data = await createRun(fixture);
    const start = vi.spyOn(FargateRenderTransport.prototype, "start").mockResolvedValue(arn);
    const status = vi
      .spyOn(FargateRenderTransport.prototype, "status")
      .mockResolvedValue("stopped");
    await data.t.engine.process(data.job);
    const { reference } = getLaunch(start);
    return { ...data, start, status, reference };
  }

  it.each(["deployment", "admitted", "permit"] as const)(
    "launches no new ECS task when the ledger crosses the cap during %s",
    async (phase) => {
      const { t, run, job } = await createRun(fixture);
      const ecs = fakeEcs();
      const restore = await interceptCorrectedSpend(t, run.id);
      const correctCost = restore.crossCap;
      if (phase === "deployment") {
        const verified = FargateRenderTransport.prototype.verifyWriter;
        vi.spyOn(FargateRenderTransport.prototype, "verifyWriter").mockImplementationOnce(
          async function (this: FargateRenderTransport, settings) {
            const result = await verified.call(this, settings);
            await correctCost();
            return result;
          },
        );
      } else if (phase === "admitted") {
        const put = t.storage.putObject.bind(t.storage);
        vi.spyOn(t.storage, "putObject").mockImplementation(async (input) => {
          if (/\/input-[^/]+\.json$/u.test(input.objectKey)) await correctCost();
          return put(input);
        });
      } else {
        const begin = claims.assertRenderLaunchAuthorized;
        vi.spyOn(claims, "assertRenderLaunchAuthorized").mockImplementationOnce(async (...args) => {
          await begin(...args);
          await correctCost();
        });
      }
      await t.engine.process(job);
      expect(ecs.deliveries).toHaveLength(0);
      expect(ecs.tasks.size).toBe(0);
      expect((await t.store.get(t.context, run.id)).pauseReason).toBe("ASSEMBLY_BUDGET_OVERRUN");
      const original = await t.db.runRenderTask.findFirst({ where: { runId: run.id } });
      if (phase === "deployment") {
        expect(original).toBeNull();
        expect(
          ecs.send.mock.calls.some(([cmd]) => cmd instanceof DescribeTaskDefinitionCommand),
        ).toBe(true);
      } else {
        expect(original).toMatchObject({ taskArn: null, dispatchAuthorized: phase === "permit" });
      }
      await expect(t.control.resume(t.context, run.id)).rejects.toThrow(
        "Reconcile the final charges",
      );
      if (phase === "admitted") vi.mocked(t.storage.putObject).mockRestore();
      if (phase === "admitted" && original)
        await t.db.runRenderTask.update({
          where: { attemptId: original.attemptId },
          data: { reapAfter: new Date(0) },
        });
      await restore.credit();
      await t.control.resume(t.context, run.id);
      await t.engine.process(job);
      expect(ecs.deliveries).toHaveLength(1);
      expect(ecs.tasks.size).toBe(1);
      if (phase === "admitted") {
        expect(ecs.deliveries[0]?.clientToken).not.toBe(original?.attemptId);
        expect(
          await t.db.runRenderTask.findUnique({ where: { attemptId: original!.attemptId } }),
        ).toMatchObject({ reapedAt: expect.any(Date), taskArn: null, dispatchAuthorized: false });
      } else if (phase === "permit") {
        expect(ecs.deliveries[0]?.clientToken).toBe(original?.attemptId);
      }
    },
  );

  it.each(["WORKSPACE", "CHANNEL"] as const)(
    "orders a new %s stop between the durable permit and the ECS send",
    async (scope) => {
      const { t, run, job } = await createRun(fixture);
      const ecs = fakeEcs();
      const stops = new EmergencyStopService(t.db, new AuditService(t.db));
      const permit = claims.assertRenderLaunchAuthorized;
      vi.spyOn(claims, "assertRenderLaunchAuthorized").mockImplementationOnce(async (...args) => {
        await permit(...args);
        await stops.set(t.context, {
          scope,
          ...(scope === "CHANNEL" && { channelId: run.channelId }),
          active: true,
          reason: "Test stop immediately before actual send",
        });
      });
      await t.engine.process(job);
      expect(ecs.deliveries).toHaveLength(0);
      expect(await t.db.runRenderTask.findFirst({ where: { runId: run.id } })).toMatchObject({
        dispatchAuthorized: true,
        taskArn: null,
      });
    },
  );

  it.each(["missing", "lower-approved-limit", "committed"] as const)(
    "holds a first dispatch when the effective budget is %s",
    async (condition) => {
      const setup = await createRun(fixture);
      const { t, run, job } = setup;
      const bill =
        condition === "lower-approved-limit"
          ? await importHistoricalBooking(
              t,
              (await historicalTextFixture(setup, "id-less")).dispatchKey,
            )
          : undefined;
      const ecs = fakeEcs();
      // Interpose after audio settles, so the test reaches the actual launch guard.
      const verify = FargateRenderTransport.prototype.verifyWriter;
      vi.spyOn(FargateRenderTransport.prototype, "verifyWriter").mockImplementationOnce(
        async function (this: FargateRenderTransport, settings) {
          const result = await verify.call(this, settings);
          await t.store.mutate(
            t.context,
            run.id,
            "fixture_dispatch_budget",
            async (db, current) => {
              if (condition === "missing")
                await db.budgetEnvelope.deleteMany({ where: { runId: run.id } });
              else {
                await db.videoRun.updateMany({
                  where: { id: run.id },
                  data: {
                    inputSnapshot: { ...(current.inputSnapshot as object), approvedMaxMinor: 550 },
                  },
                });
                await db.budgetEnvelope.updateMany({
                  where: { runId: run.id },
                  data: { spentMinor: 550, reservedMinor: condition === "committed" ? 1 : 0 },
                });
              }
              return { value: null, payload: {} };
            },
          );
          await bill?.(8);
          return result;
        },
      );
      await t.engine.process(job);
      expect(ecs.deliveries).toHaveLength(0);
      expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(0);
      expect((await t.store.get(t.context, run.id)).pauseReason).toBe("ASSEMBLY_BUDGET_OVERRUN");
      expect(
        await t.db.videoRunStep.findFirst({ where: { runId: run.id, key: "ASSEMBLING" } }),
      ).toMatchObject({ state: "RUNNING" });
    },
  );

  it("finalizes a canceled, never-permitted admission without invoking ECS", async () => {
    const { t, run, job } = await createRun(fixture);
    const ecs = fakeEcs();
    const put = t.storage.putObject.bind(t.storage);
    vi.spyOn(t.storage, "putObject").mockImplementation(async (input) => {
      if (/\/input-[^/]+\.json$/u.test(input.objectKey)) await t.control.cancel(t.context, run.id);
      return put(input);
    });
    await t.engine.process(job);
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
    expect(transport).not.toHaveBeenCalled();
    expect(ecs.deliveries).toHaveLength(0);
    expect(
      await t.db.runRenderTask.findUnique({ where: { attemptId: original.attemptId } }),
    ).toMatchObject({ reapedAt: expect.any(Date), dispatchAuthorized: false, taskArn: null });
  });

  it("serializes the bounded RunTask exchange with a competing billing write", async () => {
    const setup = await createRun(fixture);
    const { t, run, job } = setup;
    const bill = await importHistoricalBooking(
      t,
      (await historicalTextFixture(setup, "id-less")).dispatchKey,
    );
    const priorVerify = vi
      .mocked(FargateRenderTransport.prototype.verifyWriter)
      .getMockImplementation()!;
    vi.mocked(FargateRenderTransport.prototype.verifyWriter).mockImplementationOnce(
      async (settings) => {
        const verified = await priorVerify(settings);
        await t.db.budgetEnvelope.updateMany({
          where: { runId: run.id },
          data: { spentMinor: 800 },
        });
        return verified;
      },
    );
    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<string>();
    const start = vi
      .spyOn(FargateRenderTransport.prototype, "start")
      .mockImplementationOnce(async (): Promise<string> => {
        entered.resolve();
        return reply.promise;
      });
    const worker = t.engine.process(job);
    await entered.promise;
    const correction = bill(8);
    let corrected = false;
    void correction.then(
      () => {
        corrected = true;
      },
      () => {},
    );

    try {
      expect(await t.db.runRenderTask.findFirst({ where: { runId: run.id } })).toMatchObject({
        dispatchAuthorized: true,
        taskArn: null,
      });
      await expect(
        t.db.$queryRaw`SELECT id FROM video_runs WHERE id = ${run.id}::uuid FOR UPDATE NOWAIT`,
      ).rejects.toMatchObject({ meta: { driverAdapterError: { cause: { code: "55P03" } } } });
      expect(corrected).toBe(false);
    } finally {
      reply.resolve(arn);
      await worker;
    }
    await correction;
    expect(await t.db.budgetEnvelope.findFirst({ where: { runId: run.id } })).toMatchObject({
      spentMinor: 801,
    });
    expect(await t.db.runRenderTask.findFirst({ where: { runId: run.id } })).toMatchObject({
      taskArn: arn,
    });
    expect(start).toHaveBeenCalledOnce();
  });

  it("resumes a verified paid result after a correction at publication without buying again", async () => {
    const { t, run, job, bindings, reference, start } = await launched();
    await runStoredRenderTask(reference, bindings.renderer, t.storage);
    const accounting = await interceptCorrectedSpend(t, run.id);
    const open = t.storage.openObject.bind(t.storage);
    let corrected = false;
    vi.spyOn(t.storage, "openObject").mockImplementation(async (input) => {
      if (!corrected && input.objectKey.includes("/completion-")) {
        corrected = true;
        await accounting.crossCap();
      }
      return open(input);
    });
    await t.engine.process(job);
    expect(corrected).toBe(true);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe("ASSEMBLY_BUDGET_OVERRUN");
    expect(
      await t.db.videoRunStep.findFirst({ where: { runId: run.id, key: "ASSEMBLING" } }),
    ).toMatchObject({ state: "RUNNING", error: null });
    await expect(t.control.resume(t.context, run.id)).rejects.toThrow(
      "Reconcile the final charges",
    );
    await accounting.credit();
    await t.control.resume(t.context, run.id);
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    expect(start).toHaveBeenCalledOnce();
    expect(bindings.renderer.renderFromAssets).toHaveBeenCalledOnce();
  });
});

async function interceptCorrectedSpend(
  t: Awaited<ReturnType<typeof createRun>>["t"],
  runId: string,
): Promise<{ crossCap: () => Promise<void>; credit: () => Promise<void> }> {
  let saved: { spentMinor: number; overageMinor: number } | undefined;
  return {
    crossCap: async (): Promise<void> => {
      await t.store.mutate(t.context, runId, "fixture_matched_correction", async (db) => {
        const { spentMinor, overageMinor, reservedMinor, hardCapMinor } =
          await db.budgetEnvelope.findFirstOrThrow({ where: { runId } });
        saved = { spentMinor, overageMinor };
        await db.budgetEnvelope.updateMany({
          where: { runId },
          data: {
            spentMinor: 801,
            overageMinor: Math.max(0, 801 + reservedMinor - hardCapMinor),
          },
        });
        return { value: null, payload: {} };
      });
    },
    credit: async (): Promise<void> => {
      if (!saved) throw new Error("The fixture has not crossed the cap");
      const data = saved;
      await t.store.mutate(t.context, runId, "fixture_provider_credit", async (db) => {
        await db.budgetEnvelope.updateMany({ where: { runId }, data });
        return { value: null, payload: {} };
      });
    },
  };
}
