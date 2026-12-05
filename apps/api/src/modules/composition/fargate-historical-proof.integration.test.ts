import { afterEach, describe, expect, it, vi } from "vitest";
import { ECSClient } from "@aws-sdk/client-ecs";
import { FargateRenderTransport } from "../../render-task/fargate-render.js";
import { recordLegacyRenderProof } from "../../render-task/render-preview-operator.js";
import { parseStoredRenderInvocation } from "../../render-task/render-task-protocol.js";
import { dispatchSchema } from "../../render-task/render-task-journal.js";
import { reapRenderTasks } from "../../render-task/render-task-reaper.js";
import { runStoredRenderTask } from "../../render-task/stored-render-task.js";
import { recordAssemblyFailure } from "../orchestration/assembly-recovery.js";
import { RENDER_RECONCILIATION_REQUIRED } from "../runs/run-render-stage.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { LocalAssemblyFailure } from "./local-assembly-failure.js";
import { createRun, fakeEcs, nextSweep } from "./fargate-reconciliation.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("Historical replay denial recovery", () => {
  const fixture = runsFixture();
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("still adopts the exact original when the reaper confirmed shutdown before proof import", async () => {
    const { t, run, job, bindings } = await createRun(fixture);
    const ecs = fakeEcs();
    ecs.fault.run = "after-commit";
    await t.engine.process(job);
    const command = ecs.deliveries[0]!.overrides!.containerOverrides![0]!.command!;
    const reference = parseStoredRenderInvocation(command.slice(2));
    await runStoredRenderTask(reference, bindings.renderer, t.storage);

    // Persist the diagnostic emitted by an older worker after a rejected replay.
    await recordAssemblyFailure(
      t.runs,
      t.context,
      await t.store.get(t.context, run.id),
      new LocalAssemblyFailure(
        "LOCAL_RENDER_FAILED",
        "The render task was rejected. Check the render configuration.",
      ),
    );

    const client = new ECSClient({ region: "ap-south-1", maxAttempts: 1 });
    try {
      const transport = new FargateRenderTransport(client);
      await expect(reapRenderTasks(t.db, () => transport, run.workspaceId)).resolves.toEqual({
        closed: 0,
        pending: 1,
      });
      await nextSweep(t.db, reference.attemptId);
      await expect(reapRenderTasks(t.db, () => transport, run.workspaceId)).resolves.toEqual({
        closed: 1,
        pending: 0,
      });
    } finally {
      client.destroy();
    }
    const row = await t.db.runRenderTask.findUniqueOrThrow({
      where: { attemptId: reference.attemptId },
    });
    const launch = dispatchSchema.parse(row.launch);
    expect(row).toMatchObject({
      taskArn: ecs.tasks.get(reference.attemptId)!.taskArn,
      reapedAt: expect.any(Date),
      adoptAfterExpiry: false,
    });

    await recordLegacyRenderProof(t.db, {
      source: "ecs-terminal-record",
      workspaceId: run.workspaceId,
      runId: run.id,
      stageId: row.stageId,
      attemptId: reference.attemptId,
      inputChecksumSha256: reference.inputChecksumSha256,
      taskArn: row.taskArn,
      startedBy: reference.attemptId,
      cluster: launch.config.cluster,
      taskDefinition: launch.config.taskDefinition,
      admittedAt: launch.admittedAt,
      observedAt: new Date().toISOString(),
      actor: "fixture-operator",
      reference: "retained exact ECS STOPPED record",
      lastStatus: "STOPPED",
    });
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_RECONCILIATION_REQUIRED);
    await t.control.resume(t.context, run.id, false, { checkOriginalRender: true });
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    expect(ecs.deliveries).toHaveLength(1);
    expect(bindings.renderer.renderFromAssets).toHaveBeenCalledOnce();
  });
});
