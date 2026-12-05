import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { generating, runsFixture } from "../runs.fixture.js";
import { submissionHold } from "../run-outcomes.js";
import { RECOVERY_PRINCIPAL, type RunJob } from "../runs.types.js";
import { consumeRunWake } from "./run-wake-consumer.js";
import { WakeQueue } from "./wake-queue.js";

describe.skipIf(!process.env.DATABASE_URL)("durable queue connects to the run service", () => {
  const { tenant } = runsFixture();

  it("records creation and the next stage atomically without Redis", async () => {
    const t = await tenant();
    t.store.useWakeOutbox = true;
    t.runs.queue = new WakeQueue(t.db);
    const key = randomUUID();
    const run = await t.runs.create(t.context, t.brief.id, key);
    await expect(t.runs.create(t.context, t.brief.id, key)).resolves.toMatchObject({ id: run.id });
    await t.runs.enqueue(t.context, run);
    const where = { workspaceId: run.workspaceId, runId: run.id };
    const wakes = await t.db.runWake.findMany({ where });
    expect(wakes).toHaveLength(1);
    const wake = wakes[0]!;
    expect(wake.job).toMatchObject({ stage: "PLANNING" });
    await expect(
      consumeRunWake(
        t.db,
        { v: 1, wakeId: wake.id, workspaceId: wake.workspaceId },
        t.engine.process.bind(t.engine),
      ),
    ).resolves.toBe("done");
    expect((await t.store.get(t.context, run.id)).state).toBe("SCRIPTING");
    const next = await t.db.runWake.findMany({ where: { ...where, completedAt: null } });
    expect(next).toHaveLength(1);
    expect(next[0]?.job).toMatchObject({ stage: "SCRIPTING" });
  });

  it("durably continues as the editor who resumed the run after its creator lost edit access", async () => {
    const t = await tenant();
    const { workspaceId } = t.context;
    const userId = randomUUID();
    await t.db.user.create({ data: { id: userId, email: `${userId}@resume.invalid` } });
    try {
      await t.db.workspaceMembership.create({ data: { workspaceId, userId, role: "EDITOR" } });
      await t.db.workspaceMembership.update({
        where: { workspaceId_userId: { workspaceId, userId: t.context.userId } },
        data: { role: "VIEWER" },
      });
      await t.db.videoRun.update({
        where: { id: t.run.id },
        data: { pauseReason: "EMERGENCY_STOP" },
      });
      t.store.useWakeOutbox = true;
      t.runs.queue = new WakeQueue(t.db);
      const editor = { workspaceId, userId, role: "EDITOR" as const };
      const followup = vi
        .spyOn(t.runs, "enqueue")
        .mockRejectedValueOnce(new Error("interrupted after commit"));
      await expect(t.control.resume(editor, t.run.id)).rejects.toThrow("interrupted after commit");
      followup.mockRestore();

      const where = { workspaceId, runId: t.run.id, completedAt: null };
      const wakes = await t.db.runWake.findMany({ where });
      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.job).toMatchObject({ userId, stage: "PLANNING" });
      await expect(
        consumeRunWake(
          t.db,
          { v: 1, wakeId: wakes[0]!.id, workspaceId },
          t.engine.process.bind(t.engine),
        ),
      ).resolves.toBe("done");
      expect((await t.store.get(editor, t.run.id)).inputSnapshot).toMatchObject({
        actorId: t.context.userId,
        continuationActorId: userId,
      });
      const next = await t.db.runWake.findMany({ where });
      expect(next).toHaveLength(1);
      expect(next[0]?.job).toMatchObject({ userId, stage: "SCRIPTING" });
    } finally {
      await t.db.user.delete({ where: { id: userId } });
    }
  });

  it("keeps L1 approval and its stage wake together if the queue caller dies", async () => {
    const t = await tenant("L1");
    await t.engine.process(t.runs.job(t.context, t.run.id));
    t.store.useWakeOutbox = true;
    vi.spyOn(t.runs, "enqueue").mockRejectedValueOnce(new Error("lost after commit"));
    await expect(t.control.approve(t.context, t.run.id)).rejects.toThrow("lost after commit");
    const wake = await t.db.runWake.findFirstOrThrow({
      where: { runId: t.run.id, completedAt: null },
    });
    expect(wake.job).toMatchObject({ userId: t.context.userId, stage: "PLANNING" });
    await consumeRunWake(
      t.db,
      { v: 1, wakeId: wake.id, workspaceId: t.context.workspaceId },
      t.engine.process.bind(t.engine),
    );
    expect((await t.store.get(t.context, t.run.id)).state).toBe("SCRIPTING");
  });

  it("rearms a consumed child exactly once when the same owner resumes", async () => {
    const t = await tenant();
    const run = await generating(t);
    t.store.useWakeOutbox = true;
    const queue = new WakeQueue(t.db);
    t.runs.queue = queue;
    const shot = await t.db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "shot-0" },
    });
    const job = t.runs.job(t.context, run.id);
    await queue.fanout(job, [shot.id], run.revision);
    const where = { runId: run.id, dedupeKey: { startsWith: "shot:" + shot.id } };
    const old = await t.db.runWake.findFirstOrThrow({ where });
    await t.db.videoRun.update({ where: { id: run.id }, data: { pauseReason: "EMERGENCY_STOP" } });
    await consumeRunWake(
      t.db,
      { v: 1, wakeId: old.id, workspaceId: run.workspaceId },
      t.engine.process.bind(t.engine),
    );
    await t.control.resume(t.context, run.id);
    await queue.fanout(job, [shot.id], run.revision + 1);
    await queue.fanout(job, [shot.id], run.revision + 2);
    expect(await t.db.runWake.count({ where })).toBe(2);
    expect(await t.db.runWake.count({ where: { ...where, completedAt: null } })).toBe(1);
  });

  it("wakes an acknowledged sibling after a provider ID automatically clears the hold", async () => {
    const t = await tenant();
    const run = await generating(t);
    t.store.useWakeOutbox = true;
    const queue = new WakeQueue(t.db);
    t.runs.queue = queue;
    const accepted = await t.db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "shot-0" },
    });
    const sibling = await t.db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "shot-1" },
    });
    const job = t.runs.job(t.context, run.id);
    const where = { runId: run.id, dedupeKey: { startsWith: "shot:" + sibling.id } };
    await queue.fanout(job, [sibling.id], run.revision);
    const original = await t.db.runWake.findFirstOrThrow({ where });
    const waitingOnProvider = await t.db.videoRunStep.update({
      where: { id: accepted.id },
      data: { state: "RUNNING", providerId: "gemini" },
    });
    await t.db.videoRun.update({
      where: { id: run.id },
      data: { pauseReason: submissionHold(accepted.id) },
    });
    const submit = vi.spyOn(t.generation.provider, "submit");
    const consume = (wakeId: string): Promise<string> =>
      consumeRunWake(
        t.db,
        { v: 1, wakeId, workspaceId: run.workspaceId },
        t.engine.process.bind(t.engine),
      );
    await expect(consume(original.id)).resolves.toBe("done");
    expect(submit).not.toHaveBeenCalled();

    const recovery = { ...t.context, userId: RECOVERY_PRINCIPAL };
    await t.runs.attachJob(recovery, waitingOnProvider, "recovered-provider-job");
    const resumed = await t.store.get(t.context, run.id);
    expect(resumed).toMatchObject({ state: "GENERATING", pauseReason: null });
    const parent = await t.db.runWake.findFirstOrThrow({
      where: { runId: run.id, dedupeKey: { startsWith: "run-step:" }, completedAt: null },
    });
    await expect(consume(parent.id)).resolves.toBe("done");
    await t.runs.attachJob(recovery, waitingOnProvider, "recovered-provider-job");
    await t.engine.process(job); // Another delivery can fan out under the same continuation epoch.
    const renewed = await t.db.runWake.findMany({ where: { ...where, completedAt: null } });
    expect(renewed).toHaveLength(1);
    expect(renewed[0]?.job).toMatchObject({ userId: t.context.userId, stepId: sibling.id });
    await expect(consume(renewed[0]!.id)).resolves.toBe("done");
    await expect(consume(renewed[0]!.id)).resolves.toBe("ignored");
    expect(submit).toHaveBeenCalledOnce();
    expect(await t.db.videoRunStep.findUniqueOrThrow({ where: { id: sibling.id } })).toMatchObject({
      state: "SUCCEEDED",
    });
  });

  it("fans out each shot once and records a parent wake when a child settles", async () => {
    const t = await tenant();
    await generating(t);
    t.store.useWakeOutbox = true;
    const queue = new WakeQueue(t.db);
    t.runs.queue = queue;
    const run = await t.store.get(t.context, t.run.id);
    const job = t.runs.job(t.context, run.id);
    const db = t.store.scoped(t.context);
    const shots = await db.videoRunStep.findMany({
      where: { runId: run.id, key: { startsWith: "shot-" }, state: "PENDING" },
    });
    const ids = shots.map(({ id }) => id);
    await queue.fanout(job, ids, run.revision);
    await queue.fanout(job, ids, run.revision + 1);
    const where = { workspaceId: run.workspaceId, runId: run.id };
    const wakes = await t.db.runWake.findMany({ where });
    expect(wakes.length).toBeGreaterThan(0);
    expect(wakes).toHaveLength(shots.length);
    const child = wakes[0]!;
    const settle = async ({ stepId }: RunJob): Promise<null> => {
      await db.videoRunStep.updateMany({ where: { id: stepId! }, data: { state: "SUCCEEDED" } });
      return null;
    };
    const message = { v: 1, wakeId: child.id, workspaceId: run.workspaceId };
    await expect(consumeRunWake(t.db, message, settle)).resolves.toBe("done");
    await expect(consumeRunWake(t.db, message, settle)).resolves.toBe("ignored");
    const parents = await t.db.runWake.findMany({
      where: { ...where, dedupeKey: { startsWith: "settled-shot:" } },
    });
    expect(parents).toHaveLength(1);
    expect(parents[0]?.job).toEqual(job);
  });
});
