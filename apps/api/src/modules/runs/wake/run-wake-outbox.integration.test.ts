import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { runsFixture } from "../runs.fixture.js";
import { consumeRunWake } from "./run-wake-consumer.js";
import { nextRelayDue } from "./wake-nudge.js";
import { recordRunWake, relayRunWakes, wakeMessage } from "./run-wake-outbox.js";

describe.skipIf(!process.env.DATABASE_URL)("Postgres run wake outbox", () => {
  const { tenant } = runsFixture();

  it("commits the intent with the run mutation and deduplicates exact retries", async () => {
    const t = await tenant();
    const job = t.runs.job(t.context, t.run.id);
    const key = "initial:1";
    const record = (): Promise<{ value: string; event: unknown }> =>
      t.store.mutate(t.context, t.run.id, "wake_fixture", async (_db, _run, tx) => ({
        value: await recordRunWake(tx, job, key),
        payload: {},
      }));
    await expect(
      t.store.mutate(t.context, t.run.id, "wake_fixture_rollback", async (_db, _run, tx) => {
        await recordRunWake(tx, job, key);
        throw new Error("abort transaction");
      }),
    ).rejects.toThrow("abort transaction");
    const where = { workspaceId: t.context.workspaceId, runId: t.run.id };
    expect(await t.db.runWake.count({ where })).toBe(0);
    const first = await record(),
      second = await record();
    expect(first.value).toBe(second.value);
    expect(await t.db.runWake.count({ where })).toBe(1);
    await expect(recordRunWake(t.db, { ...job, assembly: true }, key)).rejects.toThrow(
      "different job",
    );
    const foreign = { ...job, workspaceId: randomUUID() };
    await expect(recordRunWake(t.db, foreign, "invalid foreign workspace")).rejects.toThrow();
    await t.db.runWake.deleteMany({ where });
  });

  it("leases due rows to one relay, defers failures, and leaves future rows untouched", async () => {
    const t = await tenant();
    const job = t.runs.job(t.context, t.run.id);
    const due = await recordRunWake(t.db, job, "due", new Date(0));
    const future = await recordRunWake(t.db, job, "future", new Date(Date.now() + 3_600_000));
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValue(undefined);
    const outcomes = await Promise.all([
      relayRunWakes(t.db, { send }, { workspaceId: job.workspaceId }),
      relayRunWakes(t.db, { send }, { workspaceId: job.workspaceId }),
    ]);
    expect(outcomes.reduce((sum, outcome) => sum + outcome.deferred, 0)).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(wakeMessage.parse(send.mock.calls[0]?.[0])).toEqual({
      v: 1,
      workspaceId: t.context.workspaceId,
      wakeId: due,
    });
    await expect(relayRunWakes(t.db, { send }, { workspaceId: job.workspaceId })).resolves.toEqual({
      sent: 0,
      deferred: 0,
      stale: 0,
    });
    await t.db.runWake.update({ where: { id: due }, data: { availableAt: new Date(0) } });
    await expect(relayRunWakes(t.db, { send }, { workspaceId: job.workspaceId })).resolves.toEqual({
      sent: 1,
      deferred: 0,
      stale: 0,
    });
    expect(await t.db.runWake.findUniqueOrThrow({ where: { id: due } })).toMatchObject({
      failures: 1,
      publishedAt: expect.any(Date),
      leaseToken: null,
    });
    expect(await t.db.runWake.findUniqueOrThrow({ where: { id: future } })).toMatchObject({
      publishedAt: null,
      leaseToken: null,
    });
  });

  it("reclaims an expired relay lease and ignores the old transport response", async () => {
    const t = await tenant();
    const job = t.runs.job(t.context, t.run.id);
    const id = await recordRunWake(t.db, job, "expired", new Date(0));
    const pending = Promise.withResolvers<void>();
    const sent = Promise.withResolvers<void>();
    const old = relayRunWakes(
      t.db,
      {
        send: async (): Promise<void> => {
          sent.resolve();
          return pending.promise;
        },
      },
      { workspaceId: job.workspaceId },
    );
    await sent.promise;
    try {
      await t.db.runWake.update({ where: { id }, data: { leaseUntil: new Date(0) } });
      await expect(
        relayRunWakes(
          t.db,
          { send: vi.fn().mockResolvedValue(undefined) },
          { workspaceId: job.workspaceId },
        ),
      ).resolves.toEqual({ sent: 1, deferred: 0, stale: 0 });
    } finally {
      pending.resolve();
    }
    await expect(old).resolves.toEqual({ sent: 0, deferred: 0, stale: 1 });
  });
  it("repairs a lost SQS delivery using the same pointer without stealing live work", async () => {
    const t = await tenant();
    const job = t.runs.job(t.context, t.run.id);
    const options = { workspaceId: job.workspaceId };
    const stale = new Date(Date.now() - 7_200_000);
    const [lost, active, finished, fresh] = await Promise.all([
      recordRunWake(t.db, job, "lost", stale),
      recordRunWake(t.db, job, "active", stale),
      recordRunWake(t.db, job, "finished", stale),
      recordRunWake(t.db, job, "fresh", stale),
    ]);
    await t.db.runWake.updateMany({
      where: { workspaceId: job.workspaceId },
      data: { publishedAt: stale },
    });
    await t.db.runWake.updateMany({
      where: { id: active },
      data: { processingToken: randomUUID(), processingUntil: new Date(Date.now() + 60_000) },
    });
    await t.db.runWake.updateMany({ where: { id: finished }, data: { completedAt: stale } });
    await t.db.runWake.updateMany({ where: { id: fresh }, data: { publishedAt: new Date() } });
    const exhausted = await recordRunWake(t.db, job, "exhausted", stale);
    await t.db
      .$executeRaw`UPDATE run_wakes SET published_at = ${stale}, repair_attempts = 2 WHERE id = ${exhausted}::uuid`;
    const send = vi.fn().mockResolvedValue(undefined);
    expect(await relayRunWakes(t.db, { send }, options)).toMatchObject({ sent: 0 });
    const attempts = await Promise.all([
      relayRunWakes(t.db, { send }, { ...options, repair: true }),
      relayRunWakes(t.db, { send }, { ...options, repair: true }),
    ]);
    expect(attempts.reduce((n, result) => n + result.sent, 0)).toBe(1);
    const pointer = { v: 1, workspaceId: job.workspaceId, wakeId: lost };
    expect(send).toHaveBeenCalledExactlyOnceWith(pointer);
    const process = vi.fn().mockResolvedValue(null);
    expect(await consumeRunWake(t.db, pointer, process)).toBe("done");
    expect(await consumeRunWake(t.db, pointer, process)).toBe("ignored");
    expect(process).toHaveBeenCalledOnce();
  });

  it("sleeps until the first pending row can actually be claimed and does not wake an empty tenant", async () => {
    const t = await tenant();
    const job = t.runs.job(t.context, t.run.id);
    expect(await nextRelayDue(t.db, job.workspaceId)).toBeNull();
    const due = new Date(Date.now() + 8000);
    const id = await recordRunWake(t.db, job, "leased", due);
    const future = new Date(due.getTime() + 2000);
    await recordRunWake(t.db, job, "next", future);
    const leaseUntil = new Date(future.getTime() + 4000);
    await t.db.runWake.update({
      where: { id },
      data: { leaseUntil, leaseToken: randomUUID() },
    });
    expect(await nextRelayDue(t.db, job.workspaceId)).toEqual(future);
  });
});
