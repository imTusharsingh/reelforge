import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { FargateRenderTransport } from "../../render-task/fargate-render.js";
import { reapRenderTasks } from "../../render-task/render-task-reaper.js";
import * as claims from "../../render-task/run-render-claim.js";
import { readRenderCompletion, runStoredRenderTask } from "../../render-task/stored-render-task.js";
import { recordAssemblyFailure } from "../orchestration/assembly-recovery.js";
import { AssemblyInterrupted } from "../orchestration/video-run.handlers.js";
import { runsFixture } from "../runs/runs.fixture.js";
import {
  RENDER_RECONCILIATION_REQUIRED,
  RENDER_SHUTDOWN_CONFIRMED,
} from "../runs/run-render-stage.js";
import { createRun, getLaunch, arn } from "./fargate-reconciliation.fixture.js";
import { LocalAssemblyFailure } from "./local-assembly-failure.js";

describe.skipIf(!process.env.DATABASE_URL)("stopped ECS render handoff", () => {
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

  it("leaves the original owner grant attached if the worker exits after preparing a replacement claim", async () => {
    const { t, run, job, start, reference, owner, retire, replace } = await launched();
    await t.engine.process(job);
    await retire();
    await replace();
    const firstDecision = (
      await t.db.runRenderTask.findUniqueOrThrow({
        where: { attemptId: reference.attemptId },
      })
    ).replacementDecisionId;
    expect(firstDecision).toBeTruthy();
    const admission = vi
      .spyOn(claims, "admitFargateRender")
      .mockRejectedValueOnce(new AssemblyInterrupted(null));
    await expect(t.engine.process(job)).resolves.toBeNull();
    expect(admission.mock.calls[0]?.[2].attemptId).not.toBe(reference.attemptId);
    expect(await t.db.runRenderTask.findMany({ where: { runId: run.id } })).toMatchObject([
      { attemptId: reference.attemptId, replacementAuthorizedActorId: t.context.userId },
    ]);
    t.stop.stopped = true;
    await expect(t.engine.process(job)).rejects.toThrow("Run halted");
    t.stop.stopped = false;
    await t.control.resume({ ...t.context, role: "EDITOR" }, run.id);
    await expect(t.engine.process(job)).resolves.toBeNull();
    expect(start).toHaveBeenCalledOnce();
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_RECONCILIATION_REQUIRED);
    await owner(check);
    await retire();
    await replace();
    await t.engine.process(job);
    expect(start).toHaveBeenCalledTimes(2);
    const closure = (
      await t.db.runEvent.findMany({
        where: { runId: run.id, type: "render_task_claimed" },
        orderBy: { sequence: "desc" },
      })
    ).find(
      (entry) =>
        entry.payload && typeof entry.payload === "object" && "closingDecisionId" in entry.payload,
    );
    expect(closure?.payload).toMatchObject({ closingDecisionId: firstDecision });
    expect(closure?.payload).not.toMatchObject({ decisionId: firstDecision });
  });

  it("repairs an already persisted bare replacement left by the previous coordinator", async () => {
    const { t, run, job, start, reference, owner, retire, replace } = await launched();
    await t.engine.process(job);
    await retire();
    await replace();
    const prior = await t.db.runRenderTask.findUniqueOrThrow({
      where: { attemptId: reference.attemptId },
    });
    await t.db.$transaction([
      t.db.runRenderTask.update({
        where: { attemptId: reference.attemptId },
        data: { replacementAuthorizedActorId: null, verifyBeforeReplacement: false },
      }),
      t.db.videoRunStep.update({
        where: { id: prior.stageId },
        data: {
          input: {
            standaloneRender: {
              attemptId: randomUUID(),
              inputChecksumSha256: "a".repeat(64),
              consumed: false,
            },
          },
        },
      }),
    ]);
    t.stop.stopped = true;
    await expect(t.engine.process(job)).rejects.toThrow("Run halted");
    t.stop.stopped = false;
    await t.control.resume({ ...t.context, role: "EDITOR" }, run.id);
    await expect(t.engine.process(job)).resolves.toBeNull();
    expect(start).toHaveBeenCalledOnce();
    await owner(check);
    await retire();
    await replace();
    await t.engine.process(job);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it.each(["arrives after listing", "never acknowledged"] as const)(
    "recovers the finished task when its receipt PUT %s",
    async (timing) => {
      const { t, job, run, bindings, reference, start, retire, replace, owner, status } =
        await launched();
      const put = t.storage.putObject.bind(t.storage);
      const entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      vi.spyOn(t.storage, "putObject").mockImplementation(async (input) => {
        if (input.contentType === "application/json" && /\/[a-f0-9]{64}$/u.test(input.objectKey)) {
          entered.resolve();
          await release.promise;
          if (timing === "arrives after listing") await put(input);
          throw new Error("Renderer exited before the receipt acknowledgment");
        }
        return put(input);
      });
      const original = runStoredRenderTask(reference, bindings.renderer, t.storage).catch(
        (error: unknown) => error,
      );
      try {
        await entered.promise;
        vi.mocked(t.storage.putObject).mockRestore();
        status.mockRejectedValueOnce(
          Object.assign(new Error("Coordinator denied"), { name: "AccessDenied" }),
        );
        await t.engine.process(job);
        await expect(retire()).rejects.toThrow("The original render is complete");
        // Continue to exercise a publication appearing after a negative
        // retirement observation, regardless of the sharper owner guard.
        vi.spyOn(t.artifacts, "hasVerifiedRenderCompletion").mockResolvedValueOnce(false);
        await retire();
        await expect(replace()).rejects.toThrow("receipt write outstanding");
        if (timing === "arrives after listing") {
          // Simulate a grant from an older owner-side verifier. The worker's own
          // negative listing must still resolve the exact outstanding digest.
          vi.spyOn(t.artifacts, "hasVerifiedRenderCompletion").mockResolvedValueOnce(false);
          await replace();
          const list = t.storage.listRenderReceipts.bind(t.storage);
          vi.spyOn(t.storage, "listRenderReceipts").mockImplementationOnce(async function* (
            ...args
          ) {
            yield* list(...args);
            release.resolve();
            await original;
          });
        } else {
          release.resolve();
          await original;
          await owner(check);
        }
        await t.engine.process(job);
        expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
        expect(start).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        await original;
      }
    },
  );

  it("leaves a stopped writer's in-flight publication open during reaper recovery and owner check", async () => {
    const { t, job, run, bindings, reference, start, owner } = await launched();
    const put = t.storage.putObject.bind(t.storage);
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let publicationLanded = false;
    const writes = vi.spyOn(t.storage, "putObject").mockImplementation(async (input) => {
      if (input.objectKey.includes("/publication-") && !publicationLanded) {
        entered.resolve();
        await release.promise;
        const saved = await put(input);
        publicationLanded = true;
        return saved;
      }
      if (publicationLanded) throw new Error("The stopped renderer cannot issue a new request");
      return put(input);
    });
    const original = runStoredRenderTask(reference, bindings.renderer, t.storage).catch(
      (error: unknown) => error,
    );
    try {
      await entered.promise;
      const before = writes.mock.calls.length;
      await t.db.runRenderTask.update({
        where: { attemptId: reference.attemptId },
        data: { reapAfter: new Date(Date.now() - 1000) },
      });
      await expect(
        reapRenderTasks(
          t.db,
          () => ({
            status: async (): Promise<"stopped"> => "stopped",
            stop: async (): Promise<void> => undefined,
            activeTasks: async (): Promise<string[]> => [],
          }),
          t.context.workspaceId,
        ),
      ).resolves.toMatchObject({ closed: 1 });
      await t.engine.process(job);
      await expect(owner(check)).rejects.toThrow("No saved completion");
      expect(writes).toHaveBeenCalledTimes(before);
      expect(
        await t.db.runRenderTask.findUnique({ where: { attemptId: reference.attemptId } }),
      ).toMatchObject({ replacementAuthorizedActorId: null, replacementDecisionId: null });
      release.resolve();
      await original;
      writes.mockRestore();
      await owner(check);
      await t.engine.process(job);
      expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
      expect(start).toHaveBeenCalledOnce();
      expect(bindings.renderer.renderFromAssets).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await original;
    }
  });

  it("checks ECS when the final pointer is missing and adopts instead of retiring", async () => {
    const { t, job, run, bindings, reference, start, status, owner } = await launched();
    status.mockRejectedValueOnce(Object.assign(new Error("Denied"), { name: "AccessDenied" }));
    await t.engine.process(job);
    const where = { attemptId: reference.attemptId };
    expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({ reapedAt: null });
    await t.db.runRenderTask.update({ where, data: { cleanupBlockedAt: new Date() } });
    status.mockResolvedValueOnce("pending");
    await expect(owner(check)).rejects.toThrow("No saved completion yet");
    status.mockResolvedValueOnce("unknown");
    await expect(owner(check)).rejects.toThrow("not been confirmed stopped");
    await runStoredRenderTask(reference, bindings.renderer, t.storage);
    const prefix = `render-staging/${run.id}/${reference.attemptId}`;
    await t.storage.deleteObject({
      workspaceId: reference.workspaceId,
      objectKey: `${prefix}/completion-${reference.inputChecksumSha256}-${reference.writer!.fence}.json`,
    });
    expect(await readRenderCompletion(t.storage, reference)).toBeNull();
    status.mockClear();
    await owner(check);
    expect(status).toHaveBeenCalledOnce();
    await t.engine.process(job);
    expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
    expect(start).toHaveBeenCalledOnce();
    expect(await t.db.runRenderTask.findUnique({ where })).toMatchObject({
      replacementDecisionId: null,
    });
  });

  it.each(["damaged JSON", "missing receipt"])(
    "adopts a unique verified receipt behind a pointer with %s",
    async (mode) => {
      const { t, job, run, bindings, reference, start, owner } = await launched();
      await t.engine.process(job);
      await runStoredRenderTask(reference, bindings.renderer, t.storage);
      const prefix = `render-staging/${run.id}/${reference.attemptId}`;
      const digest = "f".repeat(64);
      await t.storage.putObject({
        workspaceId: reference.workspaceId,
        objectKey: `${prefix}/completion-${reference.inputChecksumSha256}${reference.writer ? `-${reference.writer.fence}` : ""}.json`,
        contentType: "application/json",
        body: Buffer.from(
          mode === "damaged JSON"
            ? "broken"
            : JSON.stringify({
                objectKey: `${prefix}/${digest}`,
                checksumSha256: digest,
                byteSize: 10,
              }),
        ),
      });
      await owner(check);
      await t.engine.process(job);
      expect((await t.store.get(t.context, run.id)).state).toBe("CRITIC");
      expect(start).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["AccessDenied", 1],
    ["NetworkError", 2],
  ] as const)(
    "parks worker verification after %s and allows an owner recheck",
    async (name, probes) => {
      const { t, run, job, start, reference, retire, replace, owner } = await launched();
      await t.engine.process(job);
      await retire();
      await expect(owner(check)).rejects.toThrow("No verified completion");
      await replace();
      const open = t.storage.openObject.bind(t.storage);
      let reads = 0;
      const denial = vi.spyOn(t.storage, "openObject").mockImplementation((input) => {
        if (input.objectKey.includes("/completion-")) {
          reads++;
          throw Object.assign(new Error("worker read failed"), { name });
        }
        return open(input);
      });
      await expect(t.engine.process(job)).resolves.toBeNull();
      await expect(t.engine.process(job)).resolves.toBeNull();
      expect(reads).toBe(probes);
      denial.mockRestore();
      expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_SHUTDOWN_CONFIRMED);
      expect(
        await t.db.runRenderTask.findUnique({ where: { attemptId: reference.attemptId } }),
      ).toMatchObject({ verifyBeforeReplacement: true, replacementAuthorizedActorId: null });
      expect(await t.runs.detail(t.context, run.id)).toMatchObject({ canCheckStoppedRender: true });
      await expect(owner(check)).rejects.toThrow("No verified completion");
      expect(start).toHaveBeenCalledOnce();
      await replace();
      await t.engine.process(job);
      expect(start).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    "The render task stopped without an output.",
    "The expired render has no saved completion. Reconcile the original task before starting another render.",
    "Unrelated local failure",
  ])("recovers only identifiable populated preview failures: %s", async (message) => {
    const { t, run, job, reference, start, status, owner, retire, replace } = await launched();
    await recordAssemblyFailure(
      t.runs,
      t.context,
      await t.store.get(t.context, run.id),
      new LocalAssemblyFailure("LOCAL_RENDER_FAILED", message),
    );
    const stage = { runId: run.id, key: "ASSEMBLING", attempt: 1 };
    expect(await t.db.videoRunStep.findFirst({ where: stage })).toMatchObject({
      state: "FAILED",
      finishedAt: expect.any(Date),
    });
    if (message === "Unrelated local failure") {
      await expect(owner(check)).rejects.toThrow("no longer available");
      expect((await t.store.get(t.context, run.id)).pauseReason).toBe("LOCAL_RENDER_FAILED");
      expect(status).not.toHaveBeenCalled();
      return;
    }
    status.mockResolvedValueOnce("pending");
    await expect(owner(check)).rejects.toThrow("not been confirmed stopped");
    expect(await t.runs.detail(t.context, run.id)).toMatchObject({ canCheckStoppedRender: true });
    await owner(check);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_RECONCILIATION_REQUIRED);
    await expect(owner(check)).rejects.toThrow("No saved completion");
    await retire();
    expect((await t.store.get(t.context, run.id)).pauseReason).toBe(RENDER_SHUTDOWN_CONFIRMED);
    expect(await t.db.videoRunStep.findFirst({ where: stage })).toMatchObject({
      state: "RUNNING",
      finishedAt: null,
    });
    expect(
      await t.db.runRenderTask.findUnique({ where: { attemptId: reference.attemptId } }),
    ).toMatchObject({
      adoptAfterExpiry: false,
      verifyBeforeReplacement: true,
      replacementAuthorizedActorId: null,
    });
    expect(start).toHaveBeenCalledOnce();
    await replace();
    await t.engine.process(job);
    expect(start).toHaveBeenCalledTimes(2);
  });
});
