import { ProviderFailure } from "@reelforge/ai-providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsFixture } from "../runs/runs.fixture.js";
import { recoverDirectorBackground } from "../scene-media/director-background.js";
import { startDirectorCollection } from "../usage-budget/text-director-intent.js";
import { WorkspaceRepository } from "../workspace/workspace.repository.js";
import { WorkspaceService } from "../workspace/workspace.service.js";
import { bindMedia } from "./media-bindings.fixture.js";
import { googleId, narrator, nativeFor } from "./director-background.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("existing director settlement sweeps", () => {
  const fixture = runsFixture();
  afterEach(() => vi.unstubAllEnvs());

  it("parks an archived accepted director after draining its signaled probe once", async () => {
    const { t, provider, step } = await acceptedDirector(fixture);
    const evidence = await t.db.textAttemptEvidence.findFirstOrThrow({
      where: { attemptId: step.id, kind: "DIRECTOR_ACCEPTED" },
    });
    await startDirectorCollection(t.db, t.context, step, evidence.nonce!);
    const workspace = new WorkspaceService(t.db, new WorkspaceRepository(t.db));
    await workspace.archive(t.context);
    // Simulate the upgrade's one-time historical arm probe.
    await t.db.textRecoveryWork.update({
      where: { workspaceId_attemptId: { workspaceId: step.workspaceId, attemptId: step.id } },
      data: { hasSpool: true },
    });
    const storage = vi.spyOn(t.artifacts, "readTextSpool");
    const generation = vi.spyOn(t.runs, "enqueue");
    await t.engine.recover();
    expect(storage).toHaveBeenCalled();
    expect(await t.db.textRecoveryWork.findFirst({ where: { attemptId: step.id } })).toMatchObject({
      hasSpool: false,
      preparedDirectorCollections: [],
    });

    storage.mockClear();
    await t.engine.recover();
    await t.engine.recover();
    expect(storage).not.toHaveBeenCalled();
    expect(await t.db.textRecoveryWork.count({ where: { attemptId: step.id } })).toBe(0);
    expect(generation).not.toHaveBeenCalled();
    expect(provider.read).not.toHaveBeenCalled();
    expect(provider.post).toHaveBeenCalledOnce();
    expect(
      await t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: step.id } }),
    ).toMatchObject({ reservedMinor: 17, grossMinor: 0, netMinor: 0 });
    expect(await provider.step()).toMatchObject({
      providerJobId: googleId,
      state: "WAITING_EXTERNAL",
    });
  });

  it("settles a staged completion after provider expiry while new dispatch remains disabled", async () => {
    const { t, provider, step, access, ports } = await acceptedDirector(fixture);
    await t.control.cancel(t.context, t.run.id);
    vi.stubEnv("PAID_TEXT_V3_ENABLED", "0");
    provider.finish();
    const journal = vi.spyOn(t.db, "$transaction");
    const storage = vi.spyOn(t.artifacts, "writeTextSpool");
    provider.read.mockImplementationOnce(async (id, dispatchKey, parse) => {
      const result = await provider.readResult(id, dispatchKey, parse);
      journal.mockRejectedValueOnce(new Error("database unavailable after completed output"));
      return result;
    });
    try {
      await t.engine.recover({ settlementsOnly: true });
    } finally {
      journal.mockRestore();
    }
    expect(storage.mock.calls.filter(([, key]) => key.includes("/collections/"))).toHaveLength(1);
    const ledger = (): ReturnType<typeof t.db.textAttemptProjection.findFirstOrThrow> =>
      t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: step.id } });
    expect(await ledger()).toMatchObject({ reservedMinor: 17, netMinor: 0 });

    // Another recovery worker may poll after the original provider result has expired,
    // independently of when the next storage sweep on this worker gets to the staged copy.
    provider.read.mockRejectedValueOnce(new ProviderFailure("INVALID", true, 0, { status: 410 }));
    await recoverDirectorBackground(access, ports, t.context);
    expect(provider.read.mock.calls.map(([id]) => id)).toEqual([googleId, googleId]);
    await t.engine.recover({ settlementsOnly: true });
    await t.engine.recover({ settlementsOnly: true });
    expect(await ledger()).toMatchObject({ reservedMinor: 0, grossMinor: 17, netMinor: 17 });
    expect(await provider.step()).toMatchObject({
      id: step.id,
      providerJobId: googleId,
      costMinor: 17,
      output: { output: expect.any(Array), usage: { output_tokens: 15 } },
    });
    expect(await t.store.get(t.context, t.run.id)).toMatchObject({ state: "CANCELED" });
    expect(provider.post).toHaveBeenCalledOnce();
    const reads = vi.spyOn(t.artifacts, "readTextSpool");
    await t.engine.recover({ settlementsOnly: true });
    expect(reads).not.toHaveBeenCalled();
    expect(process.env.PAID_TEXT_V3_ENABLED).toBe("0");
  });
});

async function acceptedDirector(fixture: ReturnType<typeof runsFixture>): Promise<{
  t: Awaited<ReturnType<typeof fixture.tenant>>;
  provider: ReturnType<typeof nativeFor>;
  step: Awaited<ReturnType<ReturnType<typeof nativeFor>["step"]>>;
  access: ReturnType<typeof bindMedia>["access"];
  ports: ReturnType<typeof bindMedia>["ports"];
}> {
  const t = await fixture.tenant("L2", 30, narrator, false);
  const provider = nativeFor(t);
  const { access, ports } = bindMedia(t, provider.native);
  const job = t.runs.job(t.context, t.run.id);
  await t.engine.process(job);
  expect(await t.engine.process(job)).toBe(12_000);
  return { t, provider, step: await provider.step(), access, ports };
}
