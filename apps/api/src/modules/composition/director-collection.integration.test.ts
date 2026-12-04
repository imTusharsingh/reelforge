import { afterEach, describe, expect, it, vi } from "vitest";
import { runsFixture } from "../runs/runs.fixture.js";
import {
  authorizeDirectorCollection,
  startDirectorCollection,
} from "../usage-budget/text-director-intent.js";
import { googleId, narrator, nativeFor } from "./director-background.fixture.js";
import { bindMedia } from "./media-bindings.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("director collection authorization", () => {
  const fixture = runsFixture();
  afterEach(() => vi.unstubAllEnvs());

  it("retires an abandoned prepared read after a verified terminal result", async () => {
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
    const abandoned = await startDirectorCollection(t.db, t.context, step, accepted.nonce!);
    await t.control.cancel(t.context, t.run.id);
    provider.read.mockResolvedValueOnce({
      status: "terminal-without-output",
      providerStatus: "failed",
      usage: {},
    });
    const reads = vi.spyOn(t.artifacts, "readTextSpool");
    await t.planning.recoverText(t.context);
    expect(reads.mock.calls.some(([, key]) => key.includes(abandoned))).toBe(false);
    await expect(
      authorizeDirectorCollection(t.db, t.context, step, accepted.nonce!, abandoned),
    ).rejects.toMatchObject({ status: 409 });
    await t.control.abandonTerminalText(t.context, t.run.id, step.id);
    await t.control.abandonTerminalText(t.context, t.run.id, step.id);
    await t.planning.recoverText(t.context);
    reads.mockClear();
    await t.planning.recoverText(t.context);
    expect(reads).not.toHaveBeenCalled();
    expect(await t.db.textRecoveryWork.findFirst({ where: { attemptId: step.id } })).toBeNull();
    expect(
      await t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: step.id } }),
    ).toMatchObject({ reservedMinor: 0, netMinor: 17 });
    expect(provider.post).toHaveBeenCalledOnce();
    expect(provider.read.mock.calls.map(([id]) => id)).toEqual([googleId]);
  });

  it("preserves a slow authorized reader across a concurrent terminal observation", async () => {
    const t = await fixture.tenant("L2", 30, narrator, false);
    const provider = nativeFor(t);
    bindMedia(t, provider.native);
    const job = t.runs.job(t.context, t.run.id);
    await t.engine.process(job);
    await t.engine.process(job);
    const step = await provider.step();
    await t.control.cancel(t.context, t.run.id);
    provider.finish();

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const journal = vi.spyOn(t.db, "$transaction");
    provider.read.mockImplementationOnce(async (id, dispatchKey, parse) => {
      entered.resolve();
      await release.promise;
      const result = await provider.readResult(id, dispatchKey, parse);
      journal.mockRejectedValueOnce(new Error("database unavailable after slow reader finished"));
      return result;
    });
    const slow = t.planning.recoverText(t.context);
    try {
      await entered.promise;
      provider.read.mockResolvedValueOnce({
        status: "terminal-without-output",
        providerStatus: "failed",
        usage: {},
      });
      await t.planning.recoverText(t.context);
      expect(
        await t.db.textAttemptEvidence.count({
          where: { attemptId: step.id, kind: "DIRECTOR_ENDED" },
        }),
      ).toBe(1);
      await expect(t.control.abandonTerminalText(t.context, t.run.id, step.id)).rejects.toThrow(
        "not awaiting terminal confirmation",
      );
    } finally {
      release.resolve();
      await slow;
      journal.mockRestore();
    }
    await t.planning.recoverText(t.context);
    await t.planning.recoverText(t.context);
    expect(
      await t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: step.id } }),
    ).toMatchObject({ reservedMinor: 0, netMinor: 17 });
    expect((await t.store.get(t.context, t.run.id)).state).toBe("CANCELED");
    expect(provider.post).toHaveBeenCalledOnce();
    expect(provider.read.mock.calls.map(([id]) => id)).toEqual([googleId, googleId]);
    const reads = vi.spyOn(t.artifacts, "readTextSpool");
    await t.planning.recoverText(t.context);
    expect(reads).not.toHaveBeenCalled();
  });
});
