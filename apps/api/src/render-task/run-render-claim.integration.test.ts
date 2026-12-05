import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { saveAssemblyOutput } from "../modules/composition/assembly-archive.js";
import { runsFixture, type Tenant } from "../modules/runs/runs.fixture.js";
import type { Run } from "../modules/runs/runs.types.js";
import type { FargateRenderTransport } from "./fargate-render.js";
import { reapRenderTasks } from "./render-task-reaper.js";
import {
  admitFargateRender,
  assertRenderLaunchAuthorized,
  attachFargateRender,
  claimAssemblyRender,
  settleAssemblyRender,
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

describe.skipIf(!process.env.DATABASE_URL)("standalone render claim transaction", () => {
  const { tenant } = runsFixture();

  it("rejects an unfenced new admission and rechecks an admitted launch after a stop", async () => {
    const t = await tenant();
    const { run, stageId } = await preparing(t);
    const { scope } = await claimAssemblyRender(t.store, t.context, run, stageId, inputs);
    const { writer: _ignored, ...legacy } = aws.config;
    await expect(
      admitFargateRender(t.store, t.context, scope, { ...aws, config: legacy }),
    ).rejects.toThrow("writer is not verified");
    expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(0);
    const dispatch = await admitFargateRender(t.store, t.context, scope, async () => aws);
    await expect(
      assertRenderLaunchAuthorized(t.store, t.context, scope, dispatch),
    ).resolves.toBeUndefined();
    await t.store.mutate(t.context, run.id, "stopped", async (db, current) => {
      await db.videoRun.updateMany({
        where: { id: current.id },
        data: { pauseReason: "EMERGENCY_STOP" },
      });
      return { value: null, payload: {} };
    });
    await expect(
      assertRenderLaunchAuthorized(t.store, t.context, scope, dispatch),
    ).rejects.toThrow();
    expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(1);
  });

  it("recognizes a committed dispatch migration without replaying or rewriting markers", async () => {
    const t = await tenant();
    const check = await readFile(
      new URL("../../../../infra/render-dispatch-column-preflight.sql", import.meta.url),
      "utf8",
    );
    await t.db.$transaction(async (tx) => {
      await tx.$executeRaw`CREATE TEMP TABLE render_dispatch_preview (id int PRIMARY KEY) ON COMMIT DROP`;
      const status = (): Promise<{ dispatch_authority_migration: string }[]> =>
        tx.$queryRawUnsafe<{ dispatch_authority_migration: string }[]>(
          check,
          "pg_temp.render_dispatch_preview",
        );
      expect(await status()).toEqual([{ dispatch_authority_migration: "not-applied" }]);
      await tx.$executeRaw`ALTER TABLE render_dispatch_preview ADD COLUMN dispatch_authorized boolean`;
      await tx.$executeRaw`INSERT INTO render_dispatch_preview VALUES (1,NULL),(2,false),(3,true)`;
      expect(await status()).toEqual([{ dispatch_authority_migration: "applied-exactly" }]);
      expect(
        await tx.$queryRaw`SELECT dispatch_authorized FROM render_dispatch_preview ORDER BY id`,
      ).toEqual([
        { dispatch_authorized: null },
        { dispatch_authorized: false },
        { dispatch_authorized: true },
      ]);
      await tx.$executeRaw`ALTER TABLE render_dispatch_preview ALTER COLUMN dispatch_authorized SET DEFAULT false`;
      expect(await status()).toEqual([{ dispatch_authority_migration: "unexpected-definition" }]);
    });
  });

  it("archives only the current result when stale and duplicate workers race", async () => {
    const t = await tenant();
    const { run, stageId } = await preparing(t);
    const first = await claimAssemblyRender(t.store, t.context, run, stageId, inputs);
    const head = await t.store.get(t.context, run.id);
    const replay = await claimAssemblyRender(t.store, t.context, head, stageId, inputs);
    expect(replay.scope).toEqual(first.scope);

    const updated = { ...inputs, transcript: "Edited render" };
    const latest = await t.store.get(t.context, run.id);
    const current = await claimAssemblyRender(t.store, t.context, latest, stageId, updated);
    expect(current.scope.attemptId).not.toBe(first.scope.attemptId);
    await expect(
      claimAssemblyRender(t.store, t.context, latest, stageId, inputs),
    ).rejects.toThrow();

    const artifact = await t.artifacts.put(t.context, "final", Buffer.from("fixture"), "video/mp4");
    const publish: Parameters<typeof settleAssemblyRender<void>>[3] = async (db, locked) => {
      await saveAssemblyOutput(db, locked, locked.revision, [artifact]);
    };
    const outcomes = await Promise.allSettled([
      settleAssemblyRender(t.store, t.context, first.scope, publish),
      settleAssemblyRender(t.store, t.context, current.scope, publish),
      settleAssemblyRender(t.store, t.context, current.scope, publish),
    ]);
    expect(outcomes[0]?.status).toBe("rejected");
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const db = t.store.scoped(t.context);
    const output = await db.videoRunStep.findMany({
      where: { runId: run.id, key: "local:assembly" },
    });
    expect(output).toHaveLength(1);
    expect(output[0]?.output).toMatchObject({ storageArtifacts: [artifact] });
    const stage = await db.videoRunStep.findFirstOrThrow({ where: { id: stageId } });
    expect(stage.input).toMatchObject({
      preserved: "fixture",
      standaloneRender: { consumed: true },
    });
  });

  it("rolls back both archive and claim consumption if settlement fails, and rejects a paused run", async () => {
    const t = await tenant();
    const { run, stageId } = await preparing(t);
    const { scope } = await claimAssemblyRender(t.store, t.context, run, stageId, inputs);
    await expect(
      settleAssemblyRender(t.store, t.context, scope, async (db, locked) => {
        await saveAssemblyOutput(db, locked, locked.revision, []);
        throw new Error("simulated interruption before commit");
      }),
    ).rejects.toThrow("simulated interruption");
    const db = t.store.scoped(t.context);
    expect(await db.videoRunStep.count({ where: { runId: run.id, key: "local:assembly" } })).toBe(
      0,
    );
    expect(await db.videoRunStep.findFirstOrThrow({ where: { id: stageId } })).toMatchObject({
      input: { standaloneRender: { consumed: false } },
    });
    await db.videoRun.updateMany({ where: { id: run.id }, data: { pauseReason: "fixture hold" } });
    await expect(
      settleAssemblyRender(t.store, t.context, scope, async () => {
        throw new Error("callback should not run");
      }),
    ).rejects.toThrow("Required assembly inputs are pending or failed");
  });
  it("does not lose an ECS acknowledgment that lands after the run pauses", async () => {
    const t = await tenant();
    const { run, stageId } = await preparing(t);
    const { scope } = await claimAssemblyRender(t.store, t.context, run, stageId, inputs);
    await admitFargateRender(t.store, t.context, scope, aws);
    const status = vi.fn<FargateRenderTransport["status"]>().mockResolvedValue("pending");
    const stop = vi.fn().mockResolvedValue(undefined);
    const transport = (): Pick<FargateRenderTransport, "stop" | "status" | "activeTasks"> => ({
      stop,
      status,
      activeTasks: vi.fn().mockResolvedValue([]),
    });
    await expect(reapRenderTasks(t.db, transport, t.context.workspaceId)).resolves.toMatchObject({
      pending: 0,
    });
    expect(stop).not.toHaveBeenCalled();
    await t.store
      .scoped(t.context)
      .videoRun.updateMany({ where: { id: run.id }, data: { pauseReason: "fixture" } });
    await expect(attachFargateRender(t.store, t.context, scope, arn)).rejects.toThrow();
    expect(
      await t.db.runRenderTask.findUnique({ where: { attemptId: scope.attemptId } }),
    ).toMatchObject({ taskArn: arn });
    await expect(reapRenderTasks(t.db, transport, t.context.workspaceId)).resolves.toMatchObject({
      pending: 1,
    });
    expect(stop).toHaveBeenCalledExactlyOnceWith(aws.config, arn);

    await t.store
      .scoped(t.context)
      .videoRun.updateMany({ where: { id: run.id }, data: { pauseReason: null } });
    const resumed = await t.store.get(t.context, run.id);
    await expect(
      claimAssemblyRender(t.store, t.context, resumed, stageId, inputs),
    ).rejects.toMatchObject({ delay: 15_000 });
    const publish = vi.fn();
    await expect(settleAssemblyRender(t.store, t.context, scope, publish)).rejects.toMatchObject({
      delay: 15_000,
    });
    expect(publish).not.toHaveBeenCalled();
    status.mockResolvedValue("stopped");
    await expect(reapRenderTasks(t.db, transport, t.context.workspaceId)).resolves.toEqual({
      closed: 0,
      pending: 0,
    });
    await t.db
      .$executeRaw`UPDATE run_render_tasks SET next_reap_at = clock_timestamp() WHERE attempt_id = ${scope.attemptId}::uuid`;
    await expect(reapRenderTasks(t.db, transport, t.context.workspaceId)).resolves.toMatchObject({
      closed: 1,
      pending: 0,
    });
    const snapshot = await t.store.get(t.context, run.id);
    await expect(
      claimAssemblyRender(t.store, t.context, snapshot, stageId, inputs),
    ).rejects.toMatchObject({
      event: { type: "render_reconciliation_required" },
    });
    expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(1);
  });

  it("adopts the same verified claim after a stopped render outlives the launch window", async () => {
    const t = await tenant();
    const { run, stageId } = await preparing(t);
    const original = await claimAssemblyRender(t.store, t.context, run, stageId, inputs);
    await admitFargateRender(t.store, t.context, original.scope, aws);
    await attachFargateRender(t.store, t.context, original.scope, arn);
    await t.db.runRenderTask.update({
      where: { attemptId: original.scope.attemptId },
      data: { reapAfter: new Date(Date.now() - 1_000) },
    });
    const status = vi.fn<FargateRenderTransport["status"]>().mockResolvedValue("unknown");
    const transport = (): Pick<FargateRenderTransport, "stop" | "status" | "activeTasks"> => ({
      status,
      stop: vi.fn(),
      activeTasks: vi.fn().mockResolvedValue([]),
    });
    await expect(reapRenderTasks(t.db, transport, t.context.workspaceId)).resolves.toEqual({
      closed: 0,
      pending: 1,
    });
    expect(
      await t.db.runRenderTask.findUnique({ where: { attemptId: original.scope.attemptId } }),
    ).toMatchObject({ reapedAt: null, adoptAfterExpiry: true });
    // The next sweep applies the reaper's backoff, even though the task is unresolved.
    await expect(reapRenderTasks(t.db, transport, t.context.workspaceId)).resolves.toEqual({
      closed: 0,
      pending: 0,
    });
    expect(status).toHaveBeenCalledOnce();
    status.mockResolvedValue("stopped");
    await t.db
      .$executeRaw`UPDATE run_render_tasks SET next_reap_at = clock_timestamp() WHERE attempt_id = ${original.scope.attemptId}::uuid`;
    const result = await reapRenderTasks(t.db, transport, t.context.workspaceId);
    expect(result.closed).toBe(1);
    const replay = await claimAssemblyRender(
      t.store,
      t.context,
      await t.store.get(t.context, run.id),
      stageId,
      inputs,
    );
    expect(replay.scope).toEqual(original.scope);
    await expect(admitFargateRender(t.store, t.context, replay.scope, aws)).rejects.toThrow();
    const publish = vi.fn().mockResolvedValue("verified");
    await expect(settleAssemblyRender(t.store, t.context, replay.scope, publish)).resolves.toBe(
      "verified",
    );
    expect(await t.db.runRenderTask.count({ where: { runId: run.id } })).toBe(1);
    await expect(settleAssemblyRender(t.store, t.context, replay.scope, publish)).rejects.toThrow();
    expect(publish).toHaveBeenCalledOnce();
  });

  it("lets later stopped tasks overtake ten failing cleanup attempts", async () => {
    const t = await tenant();
    const { run, stageId } = await preparing(t);
    const { scope } = await claimAssemblyRender(t.store, t.context, run, stageId, inputs);
    const dispatch = await admitFargateRender(t.store, t.context, scope, aws);
    await assertRenderLaunchAuthorized(t.store, t.context, scope, dispatch);
    const sample = await t.db.runRenderTask.findUniqueOrThrow({
      where: { attemptId: scope.attemptId },
    });
    const siblings = Array.from({ length: 10 }, () => ({
      ...sample,
      launch: { ...aws, admittedAt: sample.admittedAt.toISOString() },
      attemptId: randomUUID(),
      reapAfter: new Date(0),
    }));
    await t.db.runRenderTask.createMany({ data: siblings });
    await t.store.scoped(t.context).videoRun.updateMany({
      where: { id: run.id },
      data: { state: "CANCELED" },
    });
    await t.db.runRenderTask.updateMany({
      where: { attemptId: scope.attemptId },
      data: { taskArn: arn },
    });
    const transport = (): Pick<FargateRenderTransport, "stop" | "status" | "activeTasks"> => ({
      activeTasks: vi.fn().mockRejectedValue(new Error("unavailable")),
      stop: vi.fn(),
      status: vi.fn<FargateRenderTransport["status"]>().mockResolvedValue("stopped"),
    });
    expect(await reapRenderTasks(t.db, transport, t.context.workspaceId)).toEqual({
      closed: 0,
      pending: 10,
    });
    expect(await reapRenderTasks(t.db, transport, t.context.workspaceId)).toEqual({
      closed: 1,
      pending: 0,
    });
  });

  it("does not retire a late attached ARN from a stale empty active list", async () => {
    const t = await tenant();
    const { run, stageId } = await preparing(t);
    const { scope } = await claimAssemblyRender(t.store, t.context, run, stageId, inputs);
    const dispatch = await admitFargateRender(t.store, t.context, scope, aws);
    await assertRenderLaunchAuthorized(t.store, t.context, scope, dispatch);
    await t.db.runRenderTask.update({
      where: { attemptId: scope.attemptId },
      data: { reapAfter: new Date(0) },
    });
    const status = vi.fn<FargateRenderTransport["status"]>().mockResolvedValue("stopped");
    const activeTasks = vi
      .fn<FargateRenderTransport["activeTasks"]>()
      .mockImplementation(async () => {
        // The simulated launch ACK knows its ARN even though discovery's result was empty.
        await expect(attachFargateRender(t.store, t.context, scope, arn)).rejects.toMatchObject({
          delay: 15_000,
        });
        return [];
      });
    const transport = (): Pick<FargateRenderTransport, "stop" | "status" | "activeTasks"> => ({
      status,
      stop: vi.fn(),
      activeTasks,
    });
    await expect(reapRenderTasks(t.db, transport, t.context.workspaceId)).resolves.toEqual({
      closed: 0,
      pending: 1,
    });
    expect(
      await t.db.runRenderTask.findUnique({ where: { attemptId: scope.attemptId } }),
    ).toMatchObject({ taskArn: arn, reapedAt: null, reconciliationBlockedAt: null });
    await t.db
      .$executeRaw`UPDATE run_render_tasks SET next_reap_at = clock_timestamp() WHERE attempt_id = ${scope.attemptId}::uuid`;
    await expect(reapRenderTasks(t.db, transport, t.context.workspaceId)).resolves.toEqual({
      closed: 1,
      pending: 0,
    });
    expect(status).toHaveBeenCalledExactlyOnceWith(aws.config, arn);
  });

  it("finds an unacknowledged cancelled task only by its admitted attempt token", async () => {
    const t = await tenant();
    const { run, stageId } = await preparing(t);
    const { scope } = await claimAssemblyRender(t.store, t.context, run, stageId, inputs);
    const dispatch = await admitFargateRender(t.store, t.context, scope, aws);
    await assertRenderLaunchAuthorized(t.store, t.context, scope, dispatch);
    await t.store
      .scoped(t.context)
      .videoRun.updateMany({ where: { id: run.id }, data: { state: "CANCELED" } });
    const activeTasks = vi.fn().mockResolvedValue([arn]);
    const stop = vi.fn().mockResolvedValue(undefined);
    await expect(
      reapRenderTasks(
        t.db,
        () => ({
          activeTasks,
          stop,
          status: vi.fn().mockResolvedValue("pending"),
        }),
        t.context.workspaceId,
      ),
    ).resolves.toMatchObject({ pending: 1 });
    expect(activeTasks).toHaveBeenCalledExactlyOnceWith(aws.config, scope.attemptId);
    expect(stop).toHaveBeenCalledExactlyOnceWith(aws.config, arn);
  });
});
