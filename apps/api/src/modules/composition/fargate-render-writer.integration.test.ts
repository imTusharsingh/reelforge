import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { FargateRenderTransport } from "../../render-task/fargate-render.js";
import { dispatchSchema } from "../../render-task/run-render-claim.js";
import { referenceForWriter } from "../../render-task/render-task-protocol.js";
import { stageInput } from "../../render-task/render-task-journal.js";
import { runStoredRenderTask, storeRenderInput } from "../../render-task/stored-render-task.js";
import { stagingKey } from "../../render-task/render-task-result.js";
import { sha256Hex } from "../asset/storage/checksum.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { json } from "../runs/runs.types.js";
import { arn, createRun, getLaunch } from "./fargate-reconciliation.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("render writer and worker handoff", () => {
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
    const { t, job, run } = data;
    const start = vi.spyOn(FargateRenderTransport.prototype, "start").mockResolvedValue(arn);
    const status = vi
      .spyOn(FargateRenderTransport.prototype, "status")
      .mockResolvedValue("stopped");
    await t.engine.process(job);
    const { reference } = getLaunch(start);
    const owner = (action: Parameters<typeof t.control.resume>[3]): Promise<void> =>
      t.control.resume(t.context, run.id, false, action);
    const retire = (): Promise<void> => owner({ retireOriginalRender: reference.attemptId });
    const replace = (): Promise<void> => owner({ replaceStoppedRender: reference.attemptId });
    return { ...data, start, status, reference, owner, retire, replace };
  }

  it("keeps an unfenced legacy writer adoptable after a negative check without granting replacement", async () => {
    const { t, job, run, bindings, reference, start, status, owner, retire, replace } =
      await launched();
    const where = { attemptId: reference.attemptId };
    const row = await t.db.runRenderTask.findUniqueOrThrow({ where });
    const stage = await t.db.videoRunStep.findUniqueOrThrow({ where: { id: row.stageId } });
    const input = stageInput.parse(stage.input);
    const launch = dispatchSchema.parse(row.launch);
    const { writer: _writer, ...config } = launch.config;
    const previous = { ...launch, config };
    await t.db.$transaction([
      t.db.runRenderTask.update({ where, data: { launch: json(previous) } }),
      t.db.videoRunStep.update({
        where: { id: row.stageId },
        data: {
          input: json({
            ...input,
            standaloneRender: { ...input.standaloneRender, dispatch: previous },
          }),
        },
      }),
    ]);
    const prefix = `render-staging/${run.id}/${reference.attemptId}`;
    const payload = JSON.parse(
      (
        await t.storage.getObject({
          workspaceId: reference.workspaceId,
          objectKey: `${prefix}/input-${reference.inputChecksumSha256}-${reference.writer!.fence}.json`,
        })
      ).toString("utf8"),
    ) as unknown;
    const legacy = referenceForWriter(reference);
    await storeRenderInput(t.storage, payload, legacy);
    status.mockRejectedValueOnce(
      Object.assign(new Error("Coordinator denied"), { name: "AccessDenied" }),
    );
    await t.engine.process(job);
    await retire();
    await expect(replace()).rejects.toThrow("older renderer cannot be fenced");
    expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
      replacementDecisionId: null,
    });
    await runStoredRenderTask(legacy, bindings.renderer, t.storage);
    await owner(check);
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    expect(start).toHaveBeenCalledOnce();
  });

  it("reads the finished video and cover only once when adopting after reaper shutdown", async () => {
    const { t, job, run, bindings, reference, start } = await launched();
    await runStoredRenderTask(reference, bindings.renderer, t.storage);
    await t.db.runRenderTask.update({
      where: { attemptId: reference.attemptId },
      data: { reapedAt: new Date(), stopRequestedAt: new Date(), adoptAfterExpiry: true },
    });
    const watched = new Map(
      ["video", "cover"].map((kind) => [
        stagingKey(reference.runId, reference.attemptId, sha256Hex(Buffer.from(kind))),
        0,
      ]),
    );
    const open = t.storage.openObject.bind(t.storage);
    vi.spyOn(t.storage, "openObject").mockImplementation(async (...args) => {
      const reader = await open(...args);
      const key = args[0].objectKey;
      if (!watched.has(key)) return reader;
      return {
        ...reader,
        read: async (offset, size): Promise<Buffer> => {
          const bytes = await reader.read(offset, size);
          watched.set(key, watched.get(key)! + bytes.length);
          return bytes;
        },
      };
    });
    await t.engine.process(job);
    expect([...watched.values()]).toEqual([5, 5]);
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    expect(start).toHaveBeenCalledOnce();
  });
});
