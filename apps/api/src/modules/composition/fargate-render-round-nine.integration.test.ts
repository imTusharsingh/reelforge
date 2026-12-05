import { consumeRunWake } from "../runs/wake/run-wake-consumer.js";
import { recordRunWake } from "../runs/wake/run-wake-outbox.js";
import { randomUUID } from "node:crypto";
import { DescribeTaskDefinitionCommand } from "@aws-sdk/client-ecs";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { FargateRenderTransport, renderLaunchWindowMs } from "../../render-task/fargate-render.js";
import { insertRenderAdmission } from "../../render-task/render-handoff.js";
import { writeClaim } from "../../render-task/render-stage-claim.js";
import { recordLegacyRenderProof } from "../../render-task/render-preview-operator.js";
import * as claims from "../../render-task/run-render-claim.js";
import { runStoredRenderTask } from "../../render-task/stored-render-task.js";
import { runsFixture } from "../runs/runs.fixture.js";
import {
  RENDER_RECONCILIATION_REQUIRED,
  RENDER_SHUTDOWN_CONFIRMED,
} from "../runs/run-render-stage.js";
import { createRun, getLaunch, arn, config, fakeEcs } from "./fargate-reconciliation.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("round-nine render recovery", () => {
  const fixture = runsFixture();
  const check = { checkOriginalRender: true } as const;
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function launched(): Promise<
    Awaited<ReturnType<typeof createRun>> & {
      start: MockInstance<FargateRenderTransport["start"]>;
      status: MockInstance<FargateRenderTransport["status"]>;
      reference: ReturnType<typeof getLaunch>["reference"];
      owner: (
        action: Parameters<Awaited<ReturnType<typeof createRun>>["t"]["control"]["resume"]>[3],
      ) => Promise<void>;
      retire: () => Promise<void>;
      replace: () => Promise<void>;
    }
  > {
    const data = await createRun(fixture);
    const start = vi.spyOn(FargateRenderTransport.prototype, "start").mockResolvedValue(arn);
    const status = vi
      .spyOn(FargateRenderTransport.prototype, "status")
      .mockResolvedValue("stopped");
    await data.t.engine.process(data.job);
    const { reference } = getLaunch(start);
    const owner = (action: Parameters<typeof data.t.control.resume>[3]): Promise<void> =>
      data.t.control.resume(data.t.context, data.run.id, false, action);
    const retire = (): Promise<void> => owner({ retireOriginalRender: reference.attemptId });
    const replace = (): Promise<void> => owner({ replaceStoppedRender: reference.attemptId });
    return { ...data, start, status, reference, owner, retire, replace };
  }

  it.each(["before-commit", "after-commit"] as const)(
    "replays the exact old RunTask request after a %s delivery fault",
    async (fault) => {
      const { t, run, job } = await createRun(fixture);
      const ecs = fakeEcs();
      const admission = seedOldAdmission(new Date());
      ecs.fault.run = fault;
      await t.engine.process(job);
      admission.mockRestore();
      expect(ecs.tasks.size).toBe(fault === "after-commit" ? 1 : 0);
      expect(ecs.deliveries).toHaveLength(1);
      await t.engine.process(job);
      expect(ecs.deliveries).toHaveLength(2);
      expect(ecs.deliveries[1]).toEqual(ecs.deliveries[0]);
      expect(ecs.deliveries[1]?.overrides?.containerOverrides?.[0]?.command?.[2]).toBe("--stored");
      expect(ecs.tasks.size).toBe(1);
      const [logical] = [...ecs.tasks.values()];
      expect(await t.db.runRenderTask.findFirst({ where: { runId: run.id } })).toMatchObject({
        taskArn: logical?.taskArn,
      });
    },
  );

  it.each(["deployment", "admitted"] as const)(
    "launches no new ECS task when the ledger crosses the cap during %s",
    async (phase) => {
      const { t, run, job } = await createRun(fixture);
      const ecs = fakeEcs();
      const correctCost = (): ReturnType<typeof t.store.mutate> =>
        t.store.mutate(t.context, run.id, "fixture_matched_correction", async (db) => {
          const envelope = await db.budgetEnvelope.findFirstOrThrow({ where: { runId: run.id } });
          await db.budgetEnvelope.updateMany({
            where: { runId: run.id },
            data: {
              spentMinor: 801,
              overageMinor: Math.max(0, 801 + envelope.reservedMinor - envelope.hardCapMinor),
            },
          });
          return { value: null, payload: {} };
        });
      if (phase === "deployment") {
        const verified = FargateRenderTransport.prototype.verifyWriter;
        vi.spyOn(FargateRenderTransport.prototype, "verifyWriter").mockImplementationOnce(
          async function (this: FargateRenderTransport, settings) {
            const result = await verified.call(this, settings);
            await correctCost();
            return result;
          },
        );
      } else {
        const put = t.storage.putObject.bind(t.storage);
        vi.spyOn(t.storage, "putObject").mockImplementation(async (input) => {
          if (/\/input-[^/]+\.json$/u.test(input.objectKey)) await correctCost();
          return put(input);
        });
      }
      await t.engine.process(job);
      expect(ecs.deliveries).toHaveLength(0);
      expect(ecs.tasks.size).toBe(0);
      if (phase === "deployment") {
        expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(0);
        expect((await t.store.get(t.context, run.id)).pauseReason).toBe("ASSEMBLY_BUDGET_OVERRUN");
      } else {
        expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(1);
        expect((await t.store.get(t.context, run.id)).pauseReason).toBe(
          RENDER_RECONCILIATION_REQUIRED,
        );
      }
      if (phase === "deployment")
        expect(
          ecs.send.mock.calls.some(([cmd]) => cmd instanceof DescribeTaskDefinitionCommand),
        ).toBe(true);
    },
  );

  it("adopts staged media with archived stop-only evidence after ECS history disappears", async () => {
    const { t, run, job, bindings, reference, start, status, owner } = await launched();
    const put = t.storage.putObject.bind(t.storage);
    const suspendCompletion = vi.spyOn(t.storage, "putObject").mockImplementation(async (input) => {
      if (input.objectKey.includes("/completion-")) throw new Error("Completion PUT interrupted");
      return put(input);
    });
    await expect(runStoredRenderTask(reference, bindings.renderer, t.storage)).rejects.toThrow(
      "Completion PUT interrupted",
    );
    suspendCompletion.mockRestore();
    status.mockRejectedValueOnce(Object.assign(new Error("Denied"), { name: "AccessDenied" }));
    await t.engine.process(job);
    status.mockResolvedValue("unknown");
    await expect(owner(check)).rejects.toThrow("not been confirmed stopped");
    const row = await t.db.runRenderTask.findUniqueOrThrow({
      where: { attemptId: reference.attemptId },
    });
    const launch = claims.dispatchSchema.parse(row.launch);
    const proof = {
      source: "ecs-terminal-record",
      workspaceId: reference.workspaceId,
      runId: run.id,
      stageId: row.stageId,
      attemptId: row.attemptId,
      inputChecksumSha256: row.inputChecksum,
      admittedAt: launch.admittedAt,
      taskArn: arn,
      cluster: launch.config.cluster,
      taskDefinition: launch.config.taskDefinition,
      startedBy: row.attemptId,
      actor: "offline-operator",
      reference: "archived-terminal-record",
      observedAt: new Date().toISOString(),
      lastStatus: "STOPPED",
    };
    await recordLegacyRenderProof(t.db, proof);
    await owner(check);
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    expect(start).toHaveBeenCalledOnce();
    expect(bindings.renderer.renderFromAssets).toHaveBeenCalledOnce();
  });

  it("holds a well-formed publication close with no matching owner decision", async () => {
    const { t, run, job, reference, start, retire, replace } = await launched();
    await t.engine.process(job);
    await retire();
    await replace();
    const { arbitrateRenderReplacement } = await import("../../render-task/stored-render-task.js");
    const unknown = randomUUID();
    await expect(arbitrateRenderReplacement(t.storage, reference, unknown)).resolves.toEqual({
      kind: "closed",
      decisionId: unknown,
    });
    await t.engine.process(job);
    expect(start).toHaveBeenCalledOnce();
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_SHUTDOWN_CONFIRMED);
    expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(1);
  });

  it.each(["lost-ack", "stop"] as const)(
    "prepares immutable permanent output outside the run lock: %s",
    async (fault) => {
      const { t, run, job, reference, start, bindings } = await launched();
      await runStoredRenderTask(reference, bindings.renderer, t.storage);
      const entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      const original = t.storage.putObject.bind(t.storage);
      const persisted = new Map<string, number>();
      const writer = vi.spyOn(t.storage, "putObject").mockImplementation(async (input) => {
        const saved = await original(input);
        if (input.objectKey.startsWith("runs/permanent/")) {
          expect(input.ifAbsent).toBe(true);
          persisted.set(input.objectKey, (persisted.get(input.objectKey) ?? 0) + 1);
          if (input.contentType === "application/json" && persisted.size === 1) {
            entered.resolve();
            await release.promise;
            // The immutable writer should verify and reuse the bytes on a lost reply.
            if (fault === "lost-ack") throw new Error("Manifest acknowledgment lost");
          }
        }
        return saved;
      });
      const work = t.engine.process(job);
      try {
        await entered.promise;
        if (fault === "stop") {
          // Use the real run mutation while storage is still blocked.
          await t.store.mutate(t.context, run.id, "emergency_stop", async (db) => {
            await db.videoRun.updateMany({
              where: { id: run.id },
              data: { pauseReason: "EMERGENCY_STOP" },
            });
            return { value: null, payload: { entered: true } };
          });
        }
      } finally {
        release.resolve();
        await work;
      }
      expect(start).toHaveBeenCalledOnce();
      expect(writer).toHaveBeenCalled();
      expect([...persisted.values()]).toEqual([1, 1, 1]);
      expect(
        await t.db.videoRunStep.count({ where: { runId: run.id, key: "local:assembly" } }),
      ).toBe(fault === "stop" ? 0 : 1);
      if (fault === "stop")
        expect((await t.store.get(t.context, run.id)).pauseReason).toBe("EMERGENCY_STOP");
      else expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    },
  );

  it.each(["before-ack", "after-ack"] as const)(
    "does not buy or publish again on wake redelivery %s",
    async (point) => {
      const { t, run, job, reference, bindings, start } = await launched();
      await runStoredRenderTask(reference, bindings.renderer, t.storage);
      const wakeId = await recordRunWake(t.db, job, "round-nine-render", new Date(0));
      const message = { v: 1, wakeId, workspaceId: run.workspaceId };
      const handler = t.engine.process.bind(t.engine);
      if (point === "before-ack")
        await expect(
          consumeRunWake(t.db, message, async (work) => {
            await handler(work);
            throw new Error("Worker exited after publication and before wake acknowledgment");
          }),
        ).rejects.toThrow("Worker exited after publication");
      else await expect(consumeRunWake(t.db, message, handler)).resolves.toBe("done");
      await expect(consumeRunWake(t.db, message, handler)).resolves.toBe(
        point === "after-ack" ? "ignored" : "done",
      );
      expect(
        await t.db.videoRunStep.count({ where: { runId: run.id, key: "local:assembly" } }),
      ).toBe(1);
      expect(start).toHaveBeenCalledOnce();
      expect(bindings.renderer.renderFromAssets).toHaveBeenCalledOnce();
    },
  );

  it("requires positive proof to retire an expired legacy admission with no ARN", async () => {
    const { t, run, job } = await createRun(fixture);
    const ecs = fakeEcs();
    const old = seedOldAdmission(new Date(Date.now() - 48 * 60 * 60_000));
    await t.engine.process(job);
    old.mockRestore();
    expect(ecs.deliveries).toHaveLength(0);
    const row = await t.db.runRenderTask.findFirstOrThrow({ where: { runId: run.id } });
    expect(row.taskArn).toBeNull();
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_RECONCILIATION_REQUIRED);
    await expect(
      t.control.resume(t.context, run.id, false, {
        retireOriginalRender: row.attemptId,
      }),
    ).rejects.toThrow();
    const launch = claims.dispatchSchema.parse(row.launch);
    const proof = {
      source: "operator-legacy-non-dispatch",
      workspaceId: run.workspaceId,
      runId: run.id,
      stageId: row.stageId,
      attemptId: row.attemptId,
      inputChecksumSha256: row.inputChecksum,
      admittedAt: launch.admittedAt,
      cluster: launch.config.cluster,
      taskDefinition: launch.config.taskDefinition,
      startedBy: row.attemptId,
      actor: "offline-operator",
      reference: "coordinator-egress-disabled",
      independentReference: "audited-network-policy-and-dispatch-log",
      evidenceSha256: "a".repeat(64),
      observedAt: new Date().toISOString(),
    };
    await expect(
      recordLegacyRenderProof(t.db, {
        ...proof,
        observedAt: launch.admittedAt,
      }),
    ).rejects.toThrow("exact expired admission");
    await recordLegacyRenderProof(t.db, proof);
    await recordLegacyRenderProof(t.db, proof);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_SHUTDOWN_CONFIRMED);
    expect(ecs.deliveries).toHaveLength(0);
    await t.control.resume(t.context, run.id, false, { replaceStoppedRender: row.attemptId });
    await t.engine.process(job);
    expect(ecs.tasks.size).toBe(1);
    expect(ecs.deliveries).toHaveLength(1);
    expect(ecs.deliveries[0]?.clientToken).not.toBe(row.attemptId);
  });
});

// Historical state is seeded before any dispatch; no modern writer is
// retroactively relabeled and no test actually contacts ECS.
function seedOldAdmission(admittedAt: Date): MockInstance<typeof claims.admitFargateRender> {
  const { writer: _writer, ...legacyConfig } = config;
  return vi
    .spyOn(claims, "admitFargateRender")
    .mockImplementationOnce(async (store, context, scope) => {
      const dispatch = {
        region: "ap-south-1",
        config: legacyConfig,
        admittedAt: admittedAt.toISOString(),
      };
      await store.mutate(
        context,
        scope.runId,
        "fixture_legacy_admission",
        async (db, current, tx) => {
          const { stage, claim } = await claims.currentClaim(db, current, scope);
          await insertRenderAdmission(tx, scope, dispatch, renderLaunchWindowMs);
          await writeClaim(db, stage, { ...claim, dispatch });
          return { value: null, payload: {}, stepId: stage.id };
        },
      );
      return dispatch;
    });
}
