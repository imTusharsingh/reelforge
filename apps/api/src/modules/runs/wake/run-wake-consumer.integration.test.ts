import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { runsFixture } from "../runs.fixture.js";
import { runWakeBatch } from "./run-wake-batch.js";
import { consumeRunWake } from "./run-wake-consumer.js";
import { recordRunWake, relayRunWakes } from "./run-wake-outbox.js";

describe.skipIf(!process.env.DATABASE_URL)("run wake processing leases", () => {
  const { tenant } = runsFixture();

  it("processes duplicates once, uses durable delayed retry and ignores foreign messages", async () => {
    const t = await tenant();
    const job = t.runs.job(t.context, t.run.id);
    const wakeId = await recordRunWake(t.db, job, "initial", new Date(0));
    const message = { v: 1, wakeId, workspaceId: job.workspaceId };
    const transport = { send: vi.fn().mockResolvedValue(undefined) };
    await expect(
      relayRunWakes(t.db, transport, { workspaceId: job.workspaceId }),
    ).resolves.toMatchObject({ sent: 1 });

    const processing = Promise.withResolvers<void>(),
      outcome = Promise.withResolvers<number>();
    const handler = vi.fn(async (): Promise<number> => {
      processing.resolve();
      return outcome.promise;
    });
    const consuming = consumeRunWake(t.db, message, handler);
    await processing.promise;
    try {
      await expect(consumeRunWake(t.db, message, handler)).resolves.toBe("busy");
      await expect(
        consumeRunWake(t.db, { ...message, workspaceId: randomUUID() }, handler),
      ).resolves.toBe("ignored");
    } finally {
      outcome.resolve(60_000);
    }
    await expect(consuming).resolves.toBe("rescheduled");
    const before = await t.db.runWake.findUniqueOrThrow({ where: { id: wakeId } });
    expect(before.publishedAt).toBeNull();
    expect(before.availableAt.getTime()).toBeGreaterThan(Date.now());
    await expect(consumeRunWake(t.db, message, handler)).resolves.toBe("ignored");
    expect(handler).toHaveBeenCalledExactlyOnceWith(job);

    await t.db.runWake.update({ where: { id: wakeId }, data: { availableAt: new Date(0) } });
    await expect(
      relayRunWakes(t.db, transport, { workspaceId: job.workspaceId }),
    ).resolves.toMatchObject({ sent: 1 });
    expect(transport.send.mock.calls.map(([body]) => body)).toEqual([message, message]);
    const finished = vi.fn().mockResolvedValue(null);
    await expect(consumeRunWake(t.db, message, finished)).resolves.toBe("done");
    await expect(consumeRunWake(t.db, message, finished)).resolves.toBe("ignored");
    expect(finished).toHaveBeenCalledExactlyOnceWith(job);
  });

  it("cannot settle the retry from a superseded processor", async () => {
    const t = await tenant();
    const job = t.runs.job(t.context, t.run.id);
    const wakeId = await recordRunWake(t.db, job, "expired", new Date(0));
    const message = { v: 1, wakeId, workspaceId: job.workspaceId };
    const started = Promise.withResolvers<void>(),
      stale = Promise.withResolvers<null>();
    const expired = consumeRunWake(t.db, message, async (): Promise<null> => {
      started.resolve();
      return stale.promise;
    });
    await started.promise;
    try {
      await t.db.runWake.update({ where: { id: wakeId }, data: { processingUntil: new Date(0) } });
      await expect(consumeRunWake(t.db, message, vi.fn().mockResolvedValue(60_000))).resolves.toBe(
        "rescheduled",
      );
    } finally {
      stale.resolve(null);
    }
    await expect(expired).resolves.toBe("superseded");
    expect(await t.db.runWake.findUniqueOrThrow({ where: { id: wakeId } })).toMatchObject({
      completedAt: null,
      publishedAt: null,
      processingToken: null,
    });
  });

  it("reports malformed/failed records to SQS without retrying a successful record", async () => {
    const t = await tenant();
    const job = t.runs.job(t.context, t.run.id);
    const first = await recordRunWake(t.db, job, "first", new Date(0));
    const second = await recordRunWake(t.db, { ...job, assembly: true }, "second", new Date(0));
    const event = {
      Records: [
        { messageId: "invalid", body: "not-json" },
        { messageId: "oversized", body: "é".repeat(2049) },
        { messageId: "not-text", body: null },
        {
          messageId: "ok",
          body: JSON.stringify({ v: 1, workspaceId: job.workspaceId, wakeId: first }),
        },
        {
          messageId: "failed",
          body: JSON.stringify({ v: 1, workspaceId: job.workspaceId, wakeId: second }),
        },
      ],
    };
    const handler: Parameters<typeof runWakeBatch>[2] = async (job) => {
      if (job.assembly) throw new Error("worker stopped");
      return null;
    };
    await expect(runWakeBatch(t.db, event, handler)).resolves.toEqual({
      batchItemFailures: ["invalid", "oversized", "not-text", "failed"].map((itemIdentifier) => ({
        itemIdentifier,
      })),
    });
    expect(await t.db.runWake.findUniqueOrThrow({ where: { id: first } })).toMatchObject({
      completedAt: expect.any(Date),
    });
    expect(await t.db.runWake.findUniqueOrThrow({ where: { id: second } })).toMatchObject({
      completedAt: null,
      processingToken: null,
    });
  });
  it("feeds the existing run engine from the durable wake without replaying its state transition", async () => {
    const t = await tenant();
    const job = { ...t.runs.job(t.context, t.run.id), stage: "PLANNING" as const };
    const wakeId = await recordRunWake(t.db, job, "planning", new Date(0));
    const message = { v: 1, wakeId, workspaceId: job.workspaceId };
    const handler = vi.fn(t.engine.process.bind(t.engine));
    await expect(consumeRunWake(t.db, message, handler)).resolves.toBe("done");
    await expect(consumeRunWake(t.db, message, handler)).resolves.toBe("ignored");
    expect(handler).toHaveBeenCalledExactlyOnceWith(job);
    expect((await t.store.get(t.context, t.run.id)).state).toBe("SCRIPTING");
    expect(
      await t.store.scoped(t.context).runEvent.count({
        where: { runId: t.run.id, type: "transition" },
      }),
    ).toBe(1);
  });
});
