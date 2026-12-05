import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsFixture } from "../runs/runs.fixture.js";
import {
  authorizeDirectorCollection,
  startDirectorCollection,
  stopDirectorReader,
} from "../usage-budget/text-director-intent.js";
import { currentTextSenderIdentity } from "../usage-budget/text-sender-identity.js";
import { StorageObjectNotFoundError } from "../asset/storage/storage.port.js";
import { recordDirectorReaderExit } from "../usage-budget/text-director-operator.js";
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

  const exitSources = currentTextSenderIdentity().linux
    ? (["local-exit", "supervisor"] as const)
    : (["supervisor"] as const);

  it.each(exitSources)(
    "fences an authorized missing reader after verified %s and settles once",
    async (proof) => {
      const t = await fixture.tenant("L2", 30, narrator, false);
      const provider = nativeFor(t);
      bindMedia(t, provider.native);
      const job = t.runs.job(t.context, t.run.id);
      await t.engine.process(job);
      await t.engine.process(job);
      const step = await provider.step();
      const arm = await t.db.textAttemptEvidence.findFirstOrThrow({
        where: { attemptId: step.id, kind: "ARMED" },
      });
      const where = {
        workspaceId_attemptId: { workspaceId: t.context.workspaceId, attemptId: step.id },
      };
      const id = await startDirectorCollection(t.db, t.context, step, arm.nonce!);
      await authorizeDirectorCollection(t.db, t.context, step, arm.nonce!, id);
      stopDirectorReader(id); // Simulate a killed process, not an acknowledged completion.
      const current = currentTextSenderIdentity();
      if (proof === "local-exit" && !current.linux)
        throw new Error("Test requires Linux process identity");
      const reader = {
        pid: current.pid,
        platform: current.platform,
        incarnation: randomUUID(),
        ...(proof === "local-exit"
          ? {
              linux: {
                ...current.linux!,
                startTicks: String(BigInt(current.linux!.startTicks) + 1n),
              },
            }
          : {}), // An unobservable supervisor-managed reader.
      };
      const record = {
        reader,
        authorizedAt: new Date(Date.now() - 1000).toISOString(),
        writeProtocol: "independent-control",
      };
      await t.db.textRecoveryWork.update({
        where,
        data: { directorReaderIdentities: { [id]: record } },
      });
      await t.control.cancel(t.context, t.run.id);
      provider.read.mockResolvedValueOnce({
        status: "terminal-without-output",
        providerStatus: "failed",
        usage: {},
      });
      await t.planning.recoverText(t.context);
      let checkReplay: (() => Promise<void>) | undefined;
      if (proof === "supervisor") {
        await expect(t.control.abandonTerminalText(t.context, t.run.id, step.id)).rejects.toThrow();
        const audit = {
          workspaceId: t.context.workspaceId,
          attemptId: step.id,
          dispatchKey: step.idempotencyKey,
          armNonce: arm.nonce,
          collectionId: id,
          source: "supervisor-exit",
          reader,
          observedAt: new Date().toISOString(),
          actor: "operator",
          reference: "fixture-supervisor-exit",
        };
        await expect(
          recordDirectorReaderExit(t.db, { ...audit, reader: { ...reader, pid: reader.pid + 1 } }),
        ).rejects.toThrow();
        await recordDirectorReaderExit(t.db, audit);
        checkReplay = async (): Promise<void> => {
          await expect(recordDirectorReaderExit(t.db, audit)).resolves.toBeUndefined();
          await expect(
            recordDirectorReaderExit(t.db, { ...audit, reference: "changed-proof" }),
          ).rejects.toThrow("does not match the recorded proof");
        };
        await checkReplay();
      }
      await t.planning.recoverText(t.context);
      const key = `runs/text-evidence/${step.id}/${arm.nonce}/collections/${id}.json`;
      await expect(t.artifacts.readTextSpool(t.context, key)).rejects.toBeInstanceOf(
        StorageObjectNotFoundError,
      );
      await checkReplay?.();
      await t.control.abandonTerminalText(t.context, t.run.id, step.id);
      await t.control.abandonTerminalText(t.context, t.run.id, step.id);
      expect(
        await t.db.textAttemptEvidence.count({
          where: { attemptId: step.id, kind: "OWNER_CONFIRMED" },
        }),
      ).toBe(1);
      const read = vi.spyOn(t.artifacts, "readTextSpool");
      await t.planning.recoverText(t.context);
      expect(read).not.toHaveBeenCalled();
      expect(provider.post).toHaveBeenCalledOnce();
    },
  );

  it("retains the applied cleanup claim across a storage outage and removes the duplicate copy", async () => {
    const t = await fixture.tenant("L2", 30, narrator, false);
    const provider = nativeFor(t);
    bindMedia(t, provider.native);
    const job = t.runs.job(t.context, t.run.id);
    await t.engine.process(job);
    await t.engine.process(job);
    const step = await provider.step();
    const arm = await t.db.textAttemptEvidence.findFirstOrThrow({
      where: { attemptId: step.id, kind: "ARMED" },
    });
    const cleanup = vi
      .spyOn(t.artifacts, "retireDirectorTextSpool")
      .mockRejectedValueOnce(new Error("storage unavailable"));
    provider.finish();
    await t.engine.process(job);
    const work = await t.db.textRecoveryWork.findFirstOrThrow({ where: { attemptId: step.id } });
    expect(work.directorCollections).toEqual([]);
    expect(work.directorCollectionCleanup).toHaveLength(1);
    const key = `runs/text-evidence/${step.id}/${arm.nonce}/collections/${work.directorCollectionCleanup[0]}.json`;
    expect(JSON.parse((await t.artifacts.readTextSpool(t.context, key)).toString())).toMatchObject({
      kind: "SUCCEEDED",
    });
    expect(
      await t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: step.id } }),
    ).toMatchObject({ reservedMinor: 0, netMinor: 17 });
    await t.planning.recoverText(t.context);
    await expect(t.artifacts.readTextSpool(t.context, key)).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
    expect(cleanup.mock.calls.filter(([, object]) => object === key)).toHaveLength(2);
    await t.planning.recoverText(t.context);
    expect(cleanup.mock.calls.filter(([, object]) => object === key)).toHaveLength(2);
    expect(provider.post).toHaveBeenCalledOnce();
  });

  it.each(["before storage put", "after committed storage put"] as const)(
    "journals the same result through a storage transport failure %s",
    async (point) => {
      const t = await fixture.tenant("L2", 30, narrator, false);
      const provider = nativeFor(t);
      bindMedia(t, provider.native);
      const job = t.runs.job(t.context, t.run.id);
      await t.engine.process(job);
      await t.engine.process(job);
      const step = await provider.step();
      const write = t.artifacts.writeTextSpool.bind(t.artifacts);
      let intercepted = false;
      vi.spyOn(t.artifacts, "writeTextSpool").mockImplementation(async (...args) => {
        if (intercepted || !args[1].includes("/collections/")) return write(...args);
        intercepted = true;
        if (point === "after committed storage put") await write(...args);
        throw new Error("storage connection ended without a response");
      });
      provider.finish();
      await t.engine.process(job);
      expect(
        await t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: step.id } }),
      ).toMatchObject({ reservedMinor: 0, netMinor: 17 });
      await t.planning.recoverText(t.context);
      expect(await t.db.textRecoveryWork.findFirst({ where: { attemptId: step.id } })).toBeNull();
      expect(provider.post).toHaveBeenCalledOnce();
      expect(provider.read).toHaveBeenCalledOnce();
    },
  );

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
    const cleanup = vi
      .spyOn(t.artifacts, "retireDirectorTextSpool")
      .mockRejectedValue(new Error("storage role cannot tag the applied duplicate"));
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
      expect(
        (await t.db.textRecoveryWork.findFirst({ where: { attemptId: step.id } }))
          ?.directorCollectionCleanup,
      ).toHaveLength(1);
      await expect(t.control.abandonTerminalText(t.context, t.run.id, step.id)).rejects.toThrow(
        "not awaiting terminal confirmation",
      );
    } finally {
      release.resolve();
      await slow;
      journal.mockRestore();
    }
    // Recovery must apply the valid late output even when an unrelated cleanup fails.
    await t.planning.recoverText(t.context);
    expect(
      await t.db.textAttemptProjection.findFirstOrThrow({ where: { attemptId: step.id } }),
    ).toMatchObject({ reservedMinor: 0, netMinor: 17 });
    cleanup.mockRestore();
    await t.planning.recoverText(t.context);
    await t.planning.recoverText(t.context);
    expect((await t.store.get(t.context, t.run.id)).state).toBe("CANCELED");
    expect(provider.post).toHaveBeenCalledOnce();
    expect(provider.read.mock.calls.map(([id]) => id)).toEqual([googleId, googleId]);
    const reads = vi.spyOn(t.artifacts, "readTextSpool");
    await t.planning.recoverText(t.context);
    expect(reads).not.toHaveBeenCalled();
  });
});
