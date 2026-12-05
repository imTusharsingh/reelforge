import { readFile } from "node:fs/promises";
import { dispatchSchema, stageInput } from "../../render-task/render-task-journal.js";
import { recordShotFailure } from "../orchestration/video-run.billing-recovery.js";
import { ShotBillingFailure } from "../orchestration/video-run.handlers.js";
import { captureShotReceipt } from "../usage-budget/run-billing.js";
import { RunPaidCalls } from "../usage-budget/run-paid.js";
import { pricedClip } from "../runs/runs.receipt-recovery.fixture.js";
import { json, type Step } from "../runs/runs.types.js";
import { MediaReceiptSchema } from "@reelforge/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FargateRenderTransport } from "../../render-task/fargate-render.js";
import { parseStoredRenderInvocation } from "../../render-task/render-task-protocol.js";
import { runStoredRenderTask } from "../../render-task/stored-render-task.js";
import { reapRenderTasks } from "../../render-task/render-task-reaper.js";
import { AssemblyInterrupted } from "../orchestration/video-run.handlers.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { createRun, fakeEcs, arn, getLaunch } from "./fargate-reconciliation.fixture.js";
import {
  historicalTextFixture,
  importHistoricalBooking,
} from "./historical-text-receipt.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("Fargate financial holds", () => {
  const fixture = runsFixture();
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  it("keeps an accepted render through a deferred receipt, a reaper pass and actual settlement", async () => {
    const { t, run, job, bindings } = await createRun(fixture);
    const start = vi.spyOn(FargateRenderTransport.prototype, "start").mockResolvedValue(arn);
    vi.spyOn(FargateRenderTransport.prototype, "status").mockResolvedValue("stopped");
    await t.engine.process(job);
    const { reference } = getLaunch(start);
    const original = await seedSettledCharge(t, run.id);
    const paid = new RunPaidCalls(t.usage, t.store);
    const report = {
      providerId: original.providerId,
      jobId: original.providerJobId,
      receipt: { ...pricedClip(11), media: null },
    };
    const timeout = Object.assign(new Error("Settlement lock timeout"), { code: "P2028" });
    vi.spyOn(t.usage, "coverShotReceipt").mockRejectedValueOnce(timeout);
    await expect(
      captureShotReceipt(t.store, paid, t.context, original, report.receipt),
    ).rejects.toBe(timeout);
    const failure = new ShotBillingFailure(timeout, report);
    await t.store.mutate(t.context, run.id, "reconcile_required", async (db, current, tx) => {
      const result = await recordShotFailure(
        db,
        tx,
        current,
        original.id,
        failure,
        timeout,
        "RECONCILE_REQUIRED",
      );
      if (!result) throw new Error("Failed to defer accepted shot receipt");
      return result;
    });
    expect((await t.store.get(t.context, run.id)).pauseReason).toContain(
      "pending receipt correction",
    );
    const transport = vi.fn(() => {
      throw new Error("ECS access should not be needed during this hold");
    });
    await expect(reapRenderTasks(t.db, transport, run.workspaceId)).resolves.toEqual({
      closed: 0,
      pending: 0,
    });
    expect(transport).not.toHaveBeenCalled();
    expect(
      await t.db.runRenderTask.findUnique({ where: { attemptId: reference.attemptId } }),
    ).toMatchObject({ stopRequestedAt: null, taskArn: arn });
    await runStoredRenderTask(reference, bindings.renderer, t.storage);
    await captureShotReceipt(t.store, paid, t.context, original, report.receipt);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBeNull();
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    expect(start).toHaveBeenCalledOnce();
    expect(
      await t.db.usageReservation.findFirst({ where: { correlationId: original.id } }),
    ).toMatchObject({ committedMinor: 77n });
  });

  it("blocks an old or downgraded coordinator from local encoding an unconsumed newer task", async () => {
    const { t, run, job, bindings } = await createRun(fixture);
    fakeEcs();
    await t.engine.process(job);
    const journal = await t.db.runRenderTask.findFirstOrThrow({ where: { runId: run.id } });
    const read = await readFile(
      new URL("../../../../../infra/render-rollback-preflight.sql", import.meta.url),
      "utf8",
    );
    expect(await t.db.$queryRawUnsafe(read)).toContainEqual(
      expect.objectContaining({ attempt_id: journal.attemptId }),
    );
    const stage = await t.db.videoRunStep.findUniqueOrThrow({ where: { id: journal.stageId } });
    const input = stageInput.parse(stage.input);
    const prior = dispatchSchema.omit({ dispatchAuthorityVersion: true });
    expect(prior.safeParse(input.standaloneRender?.dispatch).success).toBe(false);
    // The latest coordinator also fails closed for an unknown future version.
    await t.db.videoRunStep.update({
      where: { id: stage.id },
      data: {
        input: json({
          ...input,
          standaloneRender: {
            ...input.standaloneRender,
            dispatch: { ...input.standaloneRender?.dispatch, dispatchAuthorityVersion: 99 },
          },
        }),
      },
    });
    vi.stubEnv("RENDER_EXECUTOR", undefined);
    vi.stubEnv("LOCAL_STAGED_RENDER", undefined);
    const local = vi.spyOn(bindings.renderer, "render");
    await t.engine.process(job).catch(() => undefined);
    expect(local).not.toHaveBeenCalled();
    expect(await t.db.videoRunStep.count({ where: { runId: run.id, key: "local:assembly" } })).toBe(
      0,
    );
  });

  it("holds before any admission after a matched bill and resumes after real credit beyond draft expiry", async () => {
    const setup = await createRun(fixture);
    const { t, run, job, bindings } = setup;
    const ecs = fakeEcs();
    // First collect stable audio through the actual assembly path, then stop before admission.
    vi.spyOn(FargateRenderTransport.prototype, "verifyWriter").mockRejectedValueOnce(
      new AssemblyInterrupted(0),
    );
    await t.engine.process(job);
    expect(ecs.deliveries).toHaveLength(0);
    const { dispatchKey } = await historicalTextFixture(setup, "id-less");
    const envelope = await t.db.budgetEnvelope.findFirstOrThrow({ where: { runId: run.id } });
    await t.db.budgetEnvelope.update({ where: { id: envelope.id }, data: { spentMinor: 800 } });
    const ingest = await importHistoricalBooking(t, dispatchKey);
    await ingest(8);
    expect(await t.db.budgetEnvelope.findUnique({ where: { id: envelope.id } })).toMatchObject({
      spentMinor: 801,
    });
    await t.engine.process(job);
    expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(0);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe("ASSEMBLY_BUDGET_OVERRUN");
    expect(
      await t.db.videoRunStep.findFirst({ where: { runId: run.id, key: "ASSEMBLING" } }),
    ).toMatchObject({ state: "RUNNING" });
    const draft = await t.artifacts.put(t.context, "clips", Buffer.from("shot-0"), "video/mp4");
    await t.db.videoRunStep.create({
      data: {
        workspaceId: run.workspaceId,
        runId: run.id,
        key: "fixture-expiring-copy",
        attempt: 1,
        state: "SUCCEEDED",
        input: {},
        output: { storageArtifacts: [draft] },
        idempotencyKey: `${run.id}:fixture-expiring-copy:1`,
      },
    });
    const originalClock = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(originalClock + 15 * 86_400_000);
    try {
      await t.artifacts.sweep(t.context);
    } finally {
      clock.mockRestore();
    }
    await expect(
      t.storage.getObject({ workspaceId: run.workspaceId, objectKey: draft.objectKey }),
    ).rejects.toThrow();
    const attempt = await t.db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, idempotencyKey: dispatchKey },
    });
    vi.stubEnv("PAID_TEXT_V3_ENABLED", "1");
    await t.usage.createAdjustment(t.context, {
      kind: "CREDIT",
      textAttemptId: attempt.id,
      operationKey: "credit-render-hold",
      reason: "verified provider credit",
      amountMinor: 8,
    });
    await t.control.resume(t.context, run.id);
    // Count actual modeled transport deliveries and make the encoder verify its saved inputs.
    await t.engine.process(job);
    expect(ecs.deliveries).toHaveLength(1);
    const call = ecs.deliveries[0]!;
    const reference = parseStoredRenderInvocation(
      call.overrides!.containerOverrides![0]!.command!.slice(2),
    );
    vi.mocked(bindings.renderer.renderFromAssets).mockImplementationOnce(async (input) => {
      const assets = [...input.clips.map(({ receipt }) => receipt), input.narration, input.music];
      for (const asset of assets) {
        expect(asset.objectKey).toContain(`runs/render-input/${run.id}/`);
        expect(
          await t.storage.getObject({ workspaceId: run.workspaceId, objectKey: asset.objectKey }),
        ).not.toHaveLength(0);
      }
      return {
        video: Buffer.from("video"),
        cover: Buffer.from("cover"),
        words: [{ text: "Demo", start: 0, end: 1 }],
        highlights: [null],
        cues: [{ text: "Demo", start: 0, end: 1 }],
        duration: 30,
      };
    });
    await runStoredRenderTask(reference, bindings.renderer, t.storage);
    ecs.tasks.get(reference.attemptId)!.stopped = true;
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    expect(ecs.deliveries).toHaveLength(1);
    expect(bindings.renderer.renderFromAssets).toHaveBeenCalledOnce();
  });
});

async function seedSettledCharge(
  t: Awaited<ReturnType<typeof createRun>>["t"],
  runId: string,
): Promise<Step> {
  const step = await t.db.videoRunStep.findFirstOrThrow({ where: { runId, key: "shot-0" } });
  const receipt = MediaReceiptSchema.parse((step.output as { receipt: unknown }).receipt);
  await t.db.usageReservation.create({
    data: {
      workspaceId: t.context.workspaceId,
      channelId: t.run.channelId,
      correlationId: step.id,
      idempotencyKey: `m08:${step.idempotencyKey}`,
      currency: "USD",
      category: "VIDEO_MEDIA",
      amountMinor: 70n,
      committedMinor: 70n,
      status: "COMMITTED",
      expiresAt: new Date(),
      committedAt: new Date(),
    },
  });
  await t.db.providerRequest.create({
    data: {
      workspaceId: t.context.workspaceId,
      channelId: t.run.channelId,
      correlationId: step.id,
      providerId: step.providerId!,
      capabilityId: "fixture-video",
      status: "SUCCEEDED",
      currency: "USD",
      estimatedCost: "0.70",
      actualCost: "0.70",
      responseMetadata: { dispatched: true, costKnown: true, providerJobId: step.providerJobId },
    },
  });
  await t.db.budgetEnvelope.updateMany({
    where: { runId },
    data: { spentMinor: { increment: 70 } },
  });
  return t.db.videoRunStep.update({
    where: { id: step.id },
    data: {
      costMinor: 70,
      output: json({
        ...(step.output as object),
        receipt: { ...receipt, costBasis: "BILLED", costMinor: 70 },
      }),
    },
  });
}
