import { randomUUID } from "node:crypto";
import { reaskTextAttempt } from "../usage-budget/text-attempt-owner.js";
import { ProviderFailure } from "@reelforge/ai-providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsFixture } from "../runs/runs.fixture.js";
import { bindMedia } from "./media-bindings.fixture.js";
import { googleId, narrator, nativeFor } from "./director-background.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("director background recovery", () => {
  const fixture = runsFixture();
  afterEach(() => vi.unstubAllEnvs());
  it("settles a valid full-length director plan before pricing the measured cut", async () => {
    const t = await fixture.tenant("L2", 45, narrator, false);
    const provider = nativeFor(t);
    bindMedia(t, provider.native);
    const job = t.runs.job(t.context, t.run.id);
    await t.engine.process(job);
    await t.engine.process(job);
    const run = await t.store.get(t.context, t.run.id);
    await t.db.videoRun.update({
      where: { id: run.id },
      data: {
        // Above the minimum fitted floor, below the original full-length quote.
        inputSnapshot: { ...(run.inputSnapshot as Record<string, string>), approvedMaxMinor: 450 },
      },
    });
    provider.finish();
    await t.engine.process(job);
    expect(await provider.step()).toMatchObject({ state: "SUCCEEDED" });
    expect((await t.store.get(t.context, run.id)).state).toBe("SHOT_PLANNING");
    expect(provider.native.submitted).toHaveLength(0);
    expect(provider.post).toHaveBeenCalledOnce();
  });
  it("continues the same paid job after a worker restart and settles once", async () => {
    const t = await fixture.tenant("L2", 30, narrator, false);
    const provider = nativeFor(t);
    bindMedia(t, provider.native);
    const job = t.runs.job(t.context, t.run.id);
    await t.engine.process(job);
    expect(await t.engine.process(job)).toBe(12_000);
    const admitted = await provider.step();
    expect(admitted).toMatchObject({ providerJobId: googleId, state: "WAITING_EXTERNAL" });
    expect((await t.store.get(t.context, t.run.id)).pauseReason).toBeNull();
    bindMedia(t, provider.native);
    expect(await t.engine.process(job)).toBe(12_000);
    provider.finish();
    await t.engine.process(job);
    expect(await provider.step()).toMatchObject({
      id: admitted.id,
      providerJobId: googleId,
      state: "SUCCEEDED",
    });
    expect(provider.post).toHaveBeenCalledOnce();
    expect(provider.read).toHaveBeenCalledTimes(2);
    expect(provider.read.mock.calls.map(([id]) => id)).toEqual([googleId, googleId]);
    const ledger = await t.db.textAttemptProjection.findFirstOrThrow({
      where: { attemptId: admitted.id },
    });
    expect(ledger).toMatchObject({ reservedMinor: 0, grossMinor: 17, netMinor: 17 });
  });
  it("keeps a paid hold without another POST when the ID never arrives", async () => {
    const t = await fixture.tenant("L2", 30, narrator, false);
    const provider = nativeFor(t, true);
    bindMedia(t, provider.native);
    const job = t.runs.job(t.context, t.run.id);
    await t.engine.process(job);
    await expect(t.engine.process(job)).rejects.toBeInstanceOf(ProviderFailure);
    const attempt = await provider.step();
    expect(attempt.providerJobId).toBeNull();
    expect((await t.store.get(t.context, t.run.id)).pauseReason).toContain("RECONCILE_REQUIRED");
    await t.engine.process(job);
    expect(provider.post).toHaveBeenCalledOnce();
    expect(provider.read).not.toHaveBeenCalled();
    expect(
      await t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: attempt.id } }),
    ).toMatchObject({ reservedMinor: 17, grossMinor: 0, netMinor: 0 });
  });
  it.each(["pending", "transient read failure"] as const)(
    "collects and settles the same job after a late %s",
    async (status) => {
      const t = await fixture.tenant("L2", 30, narrator, false);
      const provider = nativeFor(t);
      bindMedia(t, provider.native);
      const job = t.runs.job(t.context, t.run.id);
      await t.engine.process(job);
      expect(await t.engine.process(job)).toBe(12_000);
      const attempt = await provider.step();
      await t.db.videoRunStep.update({
        where: { id: attempt.id },
        data: { startedAt: new Date(Date.now() - 16 * 60_000) },
      });
      if (status === "transient read failure")
        provider.read.mockRejectedValueOnce(new ProviderFailure("OUTAGE", true));

      expect(await t.engine.process(job)).toBe(60_000);
      expect((await t.store.get(t.context, t.run.id)).pauseReason).toBeNull();
      expect(await provider.step()).toMatchObject({
        state: "WAITING_EXTERNAL",
        providerJobId: googleId,
      });
      provider.finish();
      await t.engine.process(job);
      expect(await provider.step()).toMatchObject({
        id: attempt.id,
        state: "SUCCEEDED",
        providerJobId: googleId,
      });
      expect(provider.post).toHaveBeenCalledOnce();
      expect(provider.read.mock.calls.map(([id]) => id)).toEqual([googleId, googleId]);
      expect(
        await t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: attempt.id } }),
      ).toMatchObject({ reservedMinor: 0, grossMinor: 17, netMinor: 17 });
    },
  );
  it.each(["deadline", "permanent"] as const)(
    "stops automated GETs on %s and allows one owner read of the original interaction",
    async (reason) => {
      const t = await fixture.tenant("L2", 30, narrator, false);
      const provider = nativeFor(t);
      bindMedia(t, provider.native);
      const job = t.runs.job(t.context, t.run.id);
      await t.engine.process(job);
      await t.engine.process(job);
      const step = await provider.step();
      if (reason === "deadline")
        await t.db.videoRunStep.update({
          where: { id: step.id },
          data: { startedAt: new Date(Date.now() - 31 * 60_000) },
        });
      else
        provider.read.mockRejectedValueOnce(
          new ProviderFailure("INVALID", true, 0, { status: 404 }),
        );
      await t.engine.process(job).catch(() => undefined);
      expect((await t.store.get(t.context, t.run.id)).pauseReason).toContain("RECONCILE_REQUIRED");
      const spoolReads = vi.spyOn(t.artifacts, "readTextSpool");
      await t.planning.recoverText(t.context);
      await t.planning.recoverText(t.context);
      expect(spoolReads).not.toHaveBeenCalled();
      expect(await t.db.textRecoveryWork.count({ where: { attemptId: step.id } })).toBe(0);
      expect(provider.read).toHaveBeenCalledOnce();
      expect(
        (await t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: step.id } }))
          .reservedMinor,
      ).toBeGreaterThan(0);
      provider.finish();
      await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
      expect(provider.read).toHaveBeenCalledTimes(2);
      expect(provider.post).toHaveBeenCalledOnce();
      expect(
        (await t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: step.id } }))
          .reservedMinor,
      ).toBe(0);
    },
  );
  it("settles a spooled completion even after the original provider ID expires", async () => {
    const t = await fixture.tenant("L2", 30, narrator, false);
    const provider = nativeFor(t);
    bindMedia(t, provider.native);
    const job = t.runs.job(t.context, t.run.id);
    await t.engine.process(job);
    await t.engine.process(job);
    const step = await provider.step();
    provider.read.mockRejectedValueOnce(new ProviderFailure("INVALID", true, 0, { status: 404 }));
    await t.engine.process(job).catch(() => undefined);
    await t.planning.recoverText(t.context);
    provider.finish();
    const work = (): ReturnType<typeof t.db.textRecoveryWork.findFirst> =>
      t.db.textRecoveryWork.findFirst({ where: { attemptId: step.id } });
    const write = vi.spyOn(t.artifacts, "writeTextSpool");
    const journal = vi.spyOn(t.db, "$transaction");
    provider.read.mockImplementationOnce(async (id, dispatchKey, parse) => {
      expect((await work())?.directorCollections).toHaveLength(1);
      const result = await provider.readResult(id, dispatchKey, parse);
      journal.mockRejectedValueOnce(new Error("database unavailable after completed output"));
      return result;
    });
    try {
      await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
    } finally {
      journal.mockRestore();
    }
    expect(write.mock.calls.filter(([, key]) => key.includes("/collections/"))).toHaveLength(1);
    expect((await work())?.directorCollections).toHaveLength(1);
    const ledger = (): ReturnType<typeof t.db.textAttemptProjection.findFirstOrThrow> =>
      t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: step.id } });
    expect(await ledger()).toMatchObject({ reservedMinor: 17, netMinor: 0 });
    provider.read.mockRejectedValueOnce(new ProviderFailure("INVALID", true, 0, { status: 410 }));
    await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
    await t.planning.recoverText(t.context);
    await t.planning.recoverText(t.context);
    expect(await ledger()).toMatchObject({ reservedMinor: 0, netMinor: 17 });
    expect(await work()).toBeNull();
    const reads = vi.spyOn(t.artifacts, "readTextSpool");
    await t.planning.recoverText(t.context);
    expect(reads).not.toHaveBeenCalled();
    expect(provider.read.mock.calls.map(([id]) => id)).toEqual([googleId, googleId, googleId]);
    expect(provider.post).toHaveBeenCalledOnce();
  });
  it("allows terminal confirmation after an identical spooled acceptance has been applied", async () => {
    const t = await fixture.tenant("L2", 30, narrator, false);
    const provider = nativeFor(t);
    bindMedia(t, provider.native);
    const job = t.runs.job(t.context, t.run.id);
    await t.engine.process(job);
    await t.engine.process(job);
    const step = await provider.step();
    const accepted = await t.db.textAttemptEvidence.findFirstOrThrow({
      where: { attemptId: step.id, kind: "DIRECTOR_ACCEPTED" },
    });
    await t.artifacts.writeTextSpool(
      t.context,
      `runs/text-evidence/${step.id}/${accepted.nonce}/DIRECTOR_ACCEPTED.json`,
      Buffer.from(JSON.stringify({ kind: accepted.kind, data: accepted.data })),
    );
    await t.control.cancel(t.context, t.run.id);
    provider.read.mockResolvedValueOnce({
      status: "terminal-without-output",
      providerStatus: "failed",
      usage: {},
    });
    await t.planning.recoverText(t.context);
    await t.control.abandonTerminalText(t.context, t.run.id, step.id);
    expect(
      (await t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: step.id } }))
        .reservedMinor,
    ).toBe(0);
    const reads = vi.spyOn(t.artifacts, "readTextSpool");
    await t.planning.recoverText(t.context);
    reads.mockClear();
    await t.planning.recoverText(t.context);
    expect(reads).not.toHaveBeenCalled();
    expect(provider.post).toHaveBeenCalledOnce();
  });
  it("holds when Gemini explicitly reports terminal failure", async () => {
    const t = await fixture.tenant("L2", 30, narrator, false);
    const provider = nativeFor(t);
    bindMedia(t, provider.native);
    const job = t.runs.job(t.context, t.run.id);
    await t.engine.process(job);
    expect(await t.engine.process(job)).toBe(12_000);
    const attempt = await provider.step();
    provider.read.mockResolvedValueOnce({
      status: "terminal-without-output",
      providerStatus: "failed",
      usage: {},
    });
    await expect(t.engine.process(job)).rejects.toThrow("RECONCILE_REQUIRED");
    expect(await provider.step()).toMatchObject({
      providerJobId: googleId,
      error: { code: "DIRECTOR_BACKGROUND_ENDED", status: "failed" },
    });
    await expect(reaskTextAttempt(t.runs, t.context, t.run.id, attempt.id)).rejects.toMatchObject({
      status: 409,
    });
    expect(
      await t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: attempt.id } }),
    ).toMatchObject({ reservedMinor: 17, grossMinor: 0, netMinor: 0 });
    expect(provider.post).toHaveBeenCalledOnce();
  });
  it("polls past the first batch of pending canceled jobs without resubmitting", async () => {
    const t = await fixture.tenant("L2", 30, narrator, false);
    const jobIds = Array.from({ length: 5 }, (_, i) => `background-batch-${i}`);
    const providers = [];
    for (const [i, providerId] of jobIds.entries()) {
      const run = i === 0 ? t.run : await t.runs.create(t.context, t.brief.id, randomUUID());
      const provider = nativeFor({ ...t, run });
      providers.push(provider);
      bindMedia(t, provider.native);
      provider.post.mockImplementationOnce(
        async (_spec, _dispatchKey, sent: () => Promise<void>) => {
          await sent();
          return providerId;
        },
      );
      const job = t.runs.job(t.context, run.id);
      await t.engine.process(job);
      expect(await t.engine.process(job)).toBe(12_000);
      await t.control.cancel(t.context, run.id);
    }
    const collector = nativeFor(t);
    bindMedia(t, collector.native);
    await t.planning.recoverText(t.context);

    expect(collector.read.mock.calls.map(([id]) => id).sort()).toEqual(jobIds);
    expect(collector.post).not.toHaveBeenCalled();
    for (const provider of providers) expect(provider.post).toHaveBeenCalledOnce();
  });
  it("collects already-accepted work after cancellation without reopening the run", async () => {
    const t = await fixture.tenant("L2", 30, narrator, false);
    const provider = nativeFor(t);
    bindMedia(t, provider.native);
    const job = t.runs.job(t.context, t.run.id);
    await t.engine.process(job);
    expect(await t.engine.process(job)).toBe(12_000);
    const attempt = await provider.step();
    await t.control.cancel(t.context, t.run.id);
    expect((await t.store.get(t.context, t.run.id)).state).toBe("CANCELED");
    provider.finish();
    await t.planning.recoverText(t.context);
    await t.planning.recoverText(t.context);
    expect((await t.store.get(t.context, t.run.id)).state).toBe("CANCELED");
    expect(provider.post).toHaveBeenCalledOnce();
    expect(provider.read).toHaveBeenCalledOnce();
    expect(
      await t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: attempt.id } }),
    ).toMatchObject({ reservedMinor: 0, grossMinor: 17, netMinor: 17 });
  });
});
