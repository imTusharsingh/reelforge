import { afterEach, describe, expect, it, vi } from "vitest";
import { FargateRenderTransport } from "../../render-task/fargate-render.js";
import { dispatchSchema, stageInput } from "../../render-task/render-task-journal.js";
import { referenceForWriter } from "../../render-task/render-task-protocol.js";
import { runRenderTask } from "../../render-task/render-task.js";
import { recordAssemblyFailure } from "../orchestration/assembly-recovery.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { json } from "../runs/runs.types.js";
import { RENDER_RECONCILIATION_REQUIRED } from "../runs/run-render-stage.js";
import { arn, createRun, getLaunch } from "./fargate-reconciliation.fixture.js";
import { LocalAssemblyFailure } from "./local-assembly-failure.js";

describe.skipIf(!process.env.DATABASE_URL)("ordinary stopped preview render", () => {
  const fixture = runsFixture();
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("adopts a late original from an unfenced ordinary-stop preview without a second launch", async () => {
    const { t, run, job, bindings } = await createRun(fixture);
    const start = vi.spyOn(FargateRenderTransport.prototype, "start").mockResolvedValue(arn);
    const status = vi
      .spyOn(FargateRenderTransport.prototype, "status")
      .mockResolvedValue("stopped");
    await t.engine.process(job);
    const { reference } = getLaunch(start);
    const checkOriginal = (): Promise<void> =>
      t.control.resume(t.context, run.id, false, { checkOriginalRender: true });
    const where = { attemptId: reference.attemptId };
    const original = await t.db.runRenderTask.findUniqueOrThrow({ where });
    const stage = await t.db.videoRunStep.findUniqueOrThrow({ where: { id: original.stageId } });
    const input = stageInput.parse(stage.input);
    const {
      config,
      dispatchAuthorityVersion: _authority,
      ...launch
    } = dispatchSchema.parse(original.launch);
    const { writer: _writer, ...oldConfig } = config;
    const oldLaunch = { ...launch, config: oldConfig };
    const legacy = referenceForWriter(reference);
    const prefix = `render-staging/${legacy.runId}/${legacy.attemptId}`;
    const manifest = JSON.parse(
      (
        await t.storage.getObject({
          workspaceId: legacy.workspaceId,
          objectKey: `${prefix}/input-${legacy.inputChecksumSha256}-${reference.writer!.fence}.json`,
        })
      ).toString("utf8"),
    ) as unknown;
    await t.db.$transaction([
      t.db.runRenderTask.update({
        where,
        data: { launch: json(oldLaunch), dispatchAuthorized: null, adoptAfterExpiry: true },
      }),
      t.db.videoRunStep.update({
        where: { id: original.stageId },
        data: {
          input: json({
            ...input,
            standaloneRender: { ...input.standaloneRender, dispatch: oldLaunch },
          }),
        },
      }),
    ]);
    await recordAssemblyFailure(
      t.runs,
      t.context,
      await t.store.get(t.context, run.id),
      new LocalAssemblyFailure("LOCAL_RENDER_FAILED", "The render task stopped without an output."),
    );
    expect(await t.db.runRenderTask.findUniqueOrThrow({ where })).toMatchObject({
      adoptAfterExpiry: false,
      verifyBeforeReplacement: false,
      legacyWritesClosed: false,
      stopRequestedAt: expect.any(Date),
    });

    // Check through the production owner endpoint; no replacement is authorized by this action.
    status.mockClear();
    await checkOriginal();
    expect(status).toHaveBeenCalledOnce();
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_RECONCILIATION_REQUIRED);
    await expect(checkOriginal()).rejects.toThrow("No saved completion");
    expect(start).toHaveBeenCalledOnce();

    // Old workers wrote the content-addressed result and final pointer, without a publication slot.
    const receipt = await runRenderTask(manifest, bindings.renderer, t.storage);
    await t.storage.putObject({
      workspaceId: legacy.workspaceId,
      objectKey: `${prefix}/completion-${legacy.inputChecksumSha256}.json`,
      contentType: "application/json",
      body: Buffer.from(JSON.stringify(receipt)),
    });
    await checkOriginal();
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    expect(await t.db.runRenderTask.findMany({ where: { runId: run.id } })).toMatchObject([
      { attemptId: legacy.attemptId, replacementDecisionId: null },
    ]);
    expect(start).toHaveBeenCalledOnce();
  });
});
