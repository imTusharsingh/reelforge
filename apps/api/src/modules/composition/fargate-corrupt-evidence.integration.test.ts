import { afterEach, describe, expect, it, vi } from "vitest";
import { parseStoredRenderInvocation } from "../../render-task/render-task-protocol.js";
import { renderControlKey } from "../../render-task/render-task-result.js";
import { readRenderCompletion, runStoredRenderTask } from "../../render-task/stored-render-task.js";
import { RENDER_RECONCILIATION_REQUIRED } from "../runs/run-render-stage.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { createRun, fakeEcs } from "./fargate-reconciliation.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("Fargate recovery with damaged evidence", () => {
  const fixture = runsFixture();
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(["keyed receipt", "publication without final pointer"] as const)(
    "adopts the original paid render after damage to the %s",
    async (damage) => {
      const { t, run, job, bindings } = await createRun(fixture);
      const ecs = fakeEcs();
      await t.engine.process(job);
      const command = ecs.deliveries[0]?.overrides?.containerOverrides?.[0]?.command;
      if (!command) throw new Error("Expected the original ECS request");
      const reference = parseStoredRenderInvocation(command.slice(2));
      const task = ecs.tasks.get(reference.attemptId);
      if (!task) throw new Error("Expected the original ECS task");
      const scope = { workspaceId: run.workspaceId };
      const completionKey = renderControlKey(reference, "completion");
      const publicationKey = renderControlKey(reference, "publication");

      ecs.fault.history = "denied";
      await t.engine.process(job);
      expect((await t.store.get(t.context, run.id)).pauseReason).toBe(
        RENDER_RECONCILIATION_REQUIRED,
      );

      const receipt = await runStoredRenderTask(reference, bindings.renderer, t.storage);
      const corrupt = Buffer.from("truncated");
      const damagedKey = damage === "keyed receipt" ? receipt.objectKey : publicationKey;
      if (damage === "publication without final pointer") {
        await t.storage.deleteObject({ ...scope, objectKey: completionKey });
        await expect(readRenderCompletion(t.storage, reference)).resolves.toBeNull();
        await expect(
          t.storage.getObject({ ...scope, objectKey: receipt.objectKey }),
        ).resolves.toHaveLength(receipt.byteSize);
      } else {
        await expect(readRenderCompletion(t.storage, reference)).resolves.toEqual(receipt);
      }
      await t.storage.putObject({
        ...scope,
        objectKey: damagedKey,
        body: corrupt,
        contentType: "application/json",
      });

      ecs.fault.history = true;
      task.stopped = true;
      await t.control.resume(t.context, run.id, false, { checkOriginalRender: true });
      await t.engine.process(job);
      await t.engine.process(job);

      expect(await t.store.get(t.context, run.id)).toMatchObject({
        state: "CRITIC",
        pauseReason: null,
      });
      expect(await t.db.runRenderTask.findMany({ where: { runId: run.id } })).toMatchObject([
        { attemptId: reference.attemptId, taskArn: task.taskArn, replacementDecisionId: null },
      ]);
      expect(
        await t.db.videoRunStep.count({ where: { runId: run.id, key: "local:assembly" } }),
      ).toBe(1);
      expect(await t.storage.getObject({ ...scope, objectKey: damagedKey })).toEqual(corrupt);
      expect(ecs.deliveries).toHaveLength(1);
      expect(ecs.tasks.size).toBe(1);
      expect(bindings.renderer.renderFromAssets).toHaveBeenCalledOnce();
    },
  );
});
