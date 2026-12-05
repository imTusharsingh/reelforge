import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { runsFixture, type Tenant } from "../modules/runs/runs.fixture.js";
import type { Run } from "../modules/runs/runs.types.js";
import { recordLegacyRenderProof } from "./render-preview-operator.js";
import {
  admitFargateRender,
  attachFargateRender,
  claimAssemblyRender,
} from "./run-render-claim.js";

const checksumSha256 = "a".repeat(64);
const asset = { objectKey: `runs/permanent/${checksumSha256}`, checksumSha256 };
const inputs = {
  clips: [{ receipt: asset, seconds: 30, transition: "cut" }],
  narration: asset,
  music: asset,
  transcript: "Test render",
  language: "English",
  pace: 1,
};

const aws = {
  region: "ap-south-1",
  config: {
    cluster: "arn:aws:ecs:ap-south-1:123456789012:cluster/render-fixture",
    taskDefinition: "arn:aws:ecs:ap-south-1:123456789012:task-definition/fixture:3",
    container: "render",
    subnets: ["subnet-aabb0011"],
    securityGroups: ["sg-aabb0011"],
    publicIp: false,
    writer: {
      protocol: "handoff-v1" as const,
      taskDefinition: "arn:aws:ecs:ap-south-1:123456789012:task-definition/fixture:3",
      container: "render",
      image: `123456789012.dkr.ecr.ap-south-1.amazonaws.com/render@sha256:${"ab".repeat(32)}`,
    },
  },
};
const arn = "arn:aws:ecs:ap-south-1:123456789012:task/render-fixture/123abc";

async function preparing(t: Tenant): Promise<{ run: Run; stageId: string }> {
  const db = t.store.scoped(t.context);
  await db.budgetEnvelope.create({ data: { workspaceId: t.context.workspaceId, runId: t.run.id } });
  await db.videoRun.updateMany({ where: { id: t.run.id }, data: { state: "ASSEMBLING" } });
  const stage = await db.videoRunStep.create({
    data: {
      workspaceId: t.context.workspaceId,
      runId: t.run.id,
      key: "ASSEMBLING",
      input: { preserved: "fixture" },
      idempotencyKey: `${t.run.id}:ASSEMBLING:1`,
      state: "RUNNING",
    },
  });
  return { run: await t.store.get(t.context, t.run.id), stageId: stage.id };
}

describe.skipIf(!process.env.DATABASE_URL)("audited ECS preview recovery", () => {
  const { tenant } = runsFixture();

  it.each([
    "The expired render has no saved completion. Reconcile the original task before starting another render.",
    "The render task stopped without an output.",
  ])("reopens the exact old ECS failure from audited STOPPED proof, once: %s", async (message) => {
    const t = await tenant();
    const { run, stageId } = await preparing(t);
    const { scope } = await claimAssemblyRender(t.store, t.context, run, stageId, inputs);
    const dispatch = await admitFargateRender(t.store, t.context, scope, aws);
    const { writer: _ignored, ...legacyConfig } = dispatch.config;
    const launch = { ...dispatch, config: legacyConfig };
    await t.db.$transaction([
      t.db.runRenderTask.update({
        where: { attemptId: scope.attemptId },
        data: {
          launch,
          taskArn: arn,
          stopRequestedAt: new Date(),
          reapedAt: null,
          adoptAfterExpiry: false,
        },
      }),
      t.db.videoRunStep.update({
        where: { id: stageId },
        data: {
          input: {
            preserved: "fixture",
            standaloneRender: {
              attemptId: scope.attemptId,
              inputChecksumSha256: scope.inputChecksumSha256,
              consumed: false,
              dispatch: { ...launch, taskArn: arn },
            },
          },
          state: "FAILED",
          finishedAt: new Date(),
          error: {
            code: "LOCAL_RENDER_FAILED",
            message: "An unrelated local FFmpeg failure.",
            localRenderFailures: 1,
          },
        },
      }),
      t.db.videoRun.update({ where: { id: run.id }, data: { pauseReason: "LOCAL_RENDER_FAILED" } }),
    ]);
    const proof = {
      ...scope,
      taskArn: arn,
      lastStatus: "STOPPED",
      cluster: legacyConfig.cluster,
      taskDefinition: legacyConfig.taskDefinition,
      admittedAt: dispatch.admittedAt,
      startedBy: scope.attemptId,
      observedAt: new Date().toISOString(),
      source: "ecs-terminal-record",
      actor: "offline DBA fixture",
      reference: "ecs-archive:terminal-task-record",
    };
    await expect(recordLegacyRenderProof(t.db, proof)).rejects.toThrow("not recoverable");
    await t.db.videoRunStep.update({
      where: { id: stageId },
      data: { error: { code: "LOCAL_RENDER_FAILED", message, localRenderFailures: 1 } },
    });
    const initial = await t.store.get(t.context, run.id);
    for (const bad of [
      { workspaceId: randomUUID() },
      { taskArn: arn + "other" },
      { attemptId: randomUUID() },
      { inputChecksumSha256: "f".repeat(64) },
      { startedBy: randomUUID() },
      { taskDefinition: legacyConfig.taskDefinition.replace(":3", ":4") },
    ]) {
      await expect(recordLegacyRenderProof(t.db, { ...proof, ...bad })).rejects.toThrow();
      expect(await t.store.get(t.context, run.id)).toMatchObject({
        revision: initial.revision,
        pauseReason: "LOCAL_RENDER_FAILED",
      });
    }
    expect(
      await t.db.runRenderTask.findUnique({ where: { attemptId: scope.attemptId } }),
    ).toMatchObject({
      reapedAt: null,
      legacyWritesClosed: false,
      replacementAuthorizedActorId: null,
    });
    await recordLegacyRenderProof(t.db, proof);
    await recordLegacyRenderProof(t.db, proof);
    await expect(recordLegacyRenderProof(t.db, { ...proof, reference: "other" })).rejects.toThrow(
      "conflicts",
    );
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      revision: initial.revision + 1,
      pauseReason: "RENDER_RECONCILIATION_REQUIRED",
    });
    expect(await t.db.videoRunStep.findUnique({ where: { id: stageId } })).toMatchObject({
      input: { preserved: "fixture" },
      state: "RUNNING",
      error: null,
    });
    expect(
      await t.db.auditEvent.count({
        where: { workspaceId: t.context.workspaceId, action: "render.legacy-stop-verified" },
      }),
    ).toBe(1);
    expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(1);
    expect(
      await t.db.runRenderTask.findUnique({ where: { attemptId: scope.attemptId } }),
    ).toMatchObject({
      reapedAt: expect.any(Date),
      adoptAfterExpiry: true,
      legacyWritesClosed: false,
      replacementAuthorizedActorId: null,
    });
    const drained = {
      ...proof,
      source: "operator-legacy-drain",
      drainReference: "qualified operator: all previously issued writes resolved",
      writesDrainedAt: new Date().toISOString(),
    };
    await recordLegacyRenderProof(t.db, drained);
    await recordLegacyRenderProof(t.db, drained);
    expect(
      await t.db.runRenderTask.findUnique({ where: { attemptId: scope.attemptId } }),
    ).toMatchObject({
      legacyWritesClosed: true,
      replacementAuthorizedActorId: null,
    });
    expect(await t.store.get(t.context, run.id)).toMatchObject({ revision: initial.revision + 2 });
  });

  it("requires separately audited publication disposition and cannot reclassify adoptable output as revoked", async () => {
    const t = await tenant();
    const { run, stageId } = await preparing(t);
    const { scope } = await claimAssemblyRender(t.store, t.context, run, stageId, inputs);
    const dispatch = await admitFargateRender(t.store, t.context, scope, aws);
    await attachFargateRender(t.store, t.context, scope, arn);
    const now = new Date();
    await t.db.$transaction([
      t.db.runRenderTask.update({
        where: { attemptId: scope.attemptId },
        data: { stopRequestedAt: now, reapedAt: now, verifyBeforeReplacement: true },
      }),
      t.db.videoRun.update({
        where: { id: run.id },
        data: { pauseReason: "RENDER_SHUTDOWN_CONFIRMED" },
      }),
    ]);
    const proof = {
      ...scope,
      admittedAt: dispatch.admittedAt,
      taskArn: arn,
      startedBy: scope.attemptId,
      cluster: aws.config.cluster,
      taskDefinition: aws.config.taskDefinition,
      lastStatus: "STOPPED",
      observedAt: now.toISOString(),
      actor: "offline DBA fixture",
      reference: "ecs-archive:terminal-task-record",
      source: "operator-publication-disposition",
      image: aws.config.writer.image,
      disposition: "revoked",
      dispositionEvidenceSha256: "c".repeat(64),
      drainReference: "retained storage manifest and journal inspection",
      writesDrainedAt: now.toISOString(),
    };
    await expect(recordLegacyRenderProof(t.db, proof)).rejects.toThrow("disposition");
    expect(
      await t.db.runRenderTask.findUnique({ where: { attemptId: scope.attemptId } }),
    ).toMatchObject({
      verifyBeforeReplacement: true,
      legacyWritesClosed: false,
      replacementAuthorizedActorId: null,
    });
    const repaired = { ...proof, disposition: "unusable" };
    await recordLegacyRenderProof(t.db, repaired);
    await recordLegacyRenderProof(t.db, repaired);
    expect(
      await t.db.runRenderTask.findUnique({ where: { attemptId: scope.attemptId } }),
    ).toMatchObject({
      verifyBeforeReplacement: true,
      legacyWritesClosed: true,
      replacementAuthorizedActorId: null,
    });
    expect(
      await t.db.auditEvent.count({
        where: {
          workspaceId: t.context.workspaceId,
          action: "render.publication-disposition-verified",
        },
      }),
    ).toBe(1);
  });
});
