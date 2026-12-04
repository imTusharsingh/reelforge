import { ProviderFailure } from "@reelforge/ai-providers";
import { ShotSpecSchema } from "@reelforge/contracts";
import { describe, expect, it, vi } from "vitest";
import { LocalAssemblyFailure } from "../composition/local-assembly-failure.js";
import { catalogEntry } from "../notifications/notifications.catalog.js";
import { RunPaidCalls } from "../usage-budget/run-paid.js";
import { OUTCOME_UNKNOWN } from "../usage-budget/run-admission-state.js";
import type { RunJob, Step } from "./runs.types.js";
import { generating, runsFixture } from "./runs.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("generation interruptions", () => {
  const fixture = runsFixture();

  it("backs off confirmed zero-cost rejections, resumes at the bound and never resends an unknown outcome", async () => {
    const t = await fixture.tenant();
    const run = await generating(t);
    const db = t.store.scoped(t.context);
    const where = { runId: run.id, key: "shot-0" };
    t.store.useWakeOutbox = true;
    const latest = (): Promise<Step> =>
      db.videoRunStep.findFirstOrThrow({ where, orderBy: { attempt: "desc" } });
    const submit = vi
      .spyOn(t.generation.provider, "submit")
      .mockRejectedValue(new ProviderFailure("RATE_LIMIT", false));
    const job = (id: string): RunJob => t.runs.job(t.context, run.id, id);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const step = await latest();
      expect(step.attempt).toBe(attempt);
      if (attempt > 1) {
        const wake = await t.db.runWake.findFirstOrThrow({
          where: { runId: run.id, job: { path: ["stepId"], equals: step.id } },
        });
        expect(wake.job).toMatchObject({ userId: t.context.userId, stepId: step.id });
        expect(
          Math.abs(
            wake.availableAt.getTime() - Number((step.output as { retryAt: number }).retryAt),
          ),
        ).toBeLessThan(1000);
      }
      if (attempt > 1) {
        expect(await t.engine.process(job(step.id))).toBeGreaterThan(0);
        expect(submit).toHaveBeenCalledTimes(attempt - 1);
        // Advance just this persisted backoff without changing the database or reservation clock.
        await db.videoRunStep.updateMany({
          where: { id: step.id },
          data: { output: { retryAt: 0 } },
        });
      }
      await t.engine.process(job(step.id));
      expect(
        await t.db.usageReservation.findFirstOrThrow({ where: { correlationId: step.id } }),
      ).toMatchObject({ status: "RELEASED", committedMinor: null });
      expect(await db.videoRunStep.findFirstOrThrow({ where: { id: step.id } })).toMatchObject({
        costMinor: 0,
        providerJobId: null,
        state: attempt < 3 ? "SKIPPED" : "FAILED",
      });
    }
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      state: "PAUSED_BUDGET",
      pauseReason: "PROVIDER_RATE_LIMIT",
    });
    await t.control.resume(t.context, run.id);
    const retry = await latest();
    expect(retry).toMatchObject({ state: "PENDING", attempt: 4 });
    await db.videoRunStep.updateMany({ where: { id: retry.id }, data: { output: { retryAt: 0 } } });
    submit.mockResolvedValueOnce({ providerJobId: "accepted-fixture-retry" });
    await t.engine.process(job(retry.id));
    expect(await latest()).toMatchObject({
      state: "SUCCEEDED",
      providerJobId: "accepted-fixture-retry",
    });

    const sibling = await db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "shot-1" },
    });
    submit.mockRejectedValueOnce(new ProviderFailure("RATE_LIMIT", true));
    vi.spyOn(t.generation.provider, "reconcile").mockResolvedValue(null);
    await expect(t.engine.process(job(sibling.id))).rejects.toThrow("RECONCILE_REQUIRED");
    await expect(t.control.resume(t.context, run.id)).rejects.toThrow("Reconcile");
    await t.engine.process(job(sibling.id));
    await t.engine.process(job(retry.id));
    expect(submit).toHaveBeenCalledTimes(5);
    expect(await db.videoRunStep.count({ where: { runId: run.id, key: sibling.key } })).toBe(1);
    expect(
      await t.db.providerRequest.findFirstOrThrow({ where: { correlationId: sibling.id } }),
    ).toMatchObject({ errorCode: OUTCOME_UNKNOWN });
  });

  it("keeps owner resume paused when a rate-limited shot lacks non-dispatch evidence", async () => {
    const t = await fixture.tenant();
    const run = await generating(t);
    const db = t.store.scoped(t.context);
    const source = await db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "shot-0" },
    });
    const dependent = await db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "shot-1" },
    });
    await db.videoRunStep.updateMany({
      where: { id: source.id },
      data: { state: "FAILED", costMinor: 0, error: { code: "PROVIDER_RATE_LIMIT" } },
    });
    await db.videoRunStep.updateMany({
      where: { id: dependent.id },
      data: {
        input: {
          ...ShotSpecSchema.parse(dependent.input),
          firstFrameFrom: { previousShotOrdinal: 0 },
        },
      },
    });
    await t.store.transition(
      t.context,
      run.id,
      run.revision,
      "PAUSED_BUDGET",
      "PROVIDER_RATE_LIMIT",
    );
    const submit = vi.spyOn(t.generation.provider, "submit");
    const enqueue = vi.spyOn(t.runs, "enqueue");

    await expect(t.control.resume(t.context, run.id)).rejects.toMatchObject({
      response: { code: "PROVIDER_RATE_LIMIT" },
    });
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      state: "PAUSED_BUDGET",
      pauseReason: "PROVIDER_RATE_LIMIT",
    });
    expect(enqueue).not.toHaveBeenCalled();
    await t.engine.process(t.runs.job(t.context, run.id, dependent.id));
    expect(submit).not.toHaveBeenCalled();
    expect(
      await db.videoRunStep.findMany({ where: { runId: run.id, key: source.key } }),
    ).toMatchObject([{ id: source.id, state: "FAILED", costMinor: 0, providerJobId: null }]);
    expect(await t.db.usageReservation.count({ where: { workspaceId: run.workspaceId } })).toBe(0);
  });

  it("names the media pause in the notification and keeps an in-flight sibling out of the receipt event", async () => {
    const t = await fixture.tenant();
    const run = await generating(t);
    const db = t.store.scoped(t.context);
    const [first, second] = await db.videoRunStep.findMany({
      where: { runId: run.id, key: { startsWith: "shot-" } },
      orderBy: { key: "asc" },
      take: 2,
    });
    const firstJob = t.runs.job(t.context, run.id, first!.id);
    const secondJob = t.runs.job(t.context, run.id, second!.id);
    const preflight = vi
      .spyOn(RunPaidCalls.prototype, "prepareReservation")
      .mockRejectedValueOnce(
        new LocalAssemblyFailure("MEDIA_TOOL_UNAVAILABLE", "FFmpeg unavailable"),
      );
    await expect(t.engine.process(firstJob)).rejects.toThrow("FFmpeg unavailable");
    preflight.mockRestore();
    const paused = await t.store.get(t.context, run.id);
    expect(paused.pauseReason).toBe("MEDIA_TOOL_UNAVAILABLE");
    const notice = catalogEntry("VIDEO_RUN_APPROVAL_REQUESTED");
    expect(notice.title(paused)).toMatch(/media tool is unavailable/i);
    expect(notice.body(paused)).toContain("MEDIA_TOOL_UNAVAILABLE");
    expect(notice.title(paused) + notice.body(paused)).not.toMatch(/approval|budget/i);

    await t.control.resume(t.context, run.id);
    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<{ providerJobId: string }>();
    vi.spyOn(t.generation.provider, "submit").mockImplementationOnce(() => {
      entered.resolve();
      return reply.promise;
    });
    const sending = t.engine.process(firstJob);
    try {
      await Promise.race([entered.promise, sending]);
      await t.engine.process(secondJob);
      expect((await t.store.get(t.context, run.id)).pauseReason).toBeNull();
      const submitted = await db.runEvent.findFirstOrThrow({
        where: { runId: run.id, stepId: second!.id, type: "provider_submitted" },
      });
      expect(submitted.payload).not.toHaveProperty("reason");
      expect(submitted.payload).not.toHaveProperty("pauseReason");
    } finally {
      reply.resolve({ providerJobId: "first-fixture-job" });
      await sending;
    }
  });
});
