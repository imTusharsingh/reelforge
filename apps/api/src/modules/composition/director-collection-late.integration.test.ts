import { randomUUID } from "node:crypto";
import { ProviderFailure } from "@reelforge/ai-providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StorageObjectNotFoundError } from "../asset/storage/storage.port.js";
import { runsFixture, type Tenant } from "../runs/runs.fixture.js";
import type { Step } from "../runs/runs.types.js";
import {
  authorizeDirectorCollection,
  readDirectorRecord,
  startDirectorCollection,
  stopDirectorReader,
} from "../usage-budget/text-director-intent.js";
import { recordDirectorReaderExit } from "../usage-budget/text-director-operator.js";
import { googleId, narrator, nativeFor } from "./director-background.fixture.js";
import { bindMedia } from "./media-bindings.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("director result control and late recovery", () => {
  const fixture = runsFixture();
  afterEach(() => vi.unstubAllEnvs());

  it("drains a completed foreign API read despite failed DB finalization", async () => {
    const f = await acceptedDirector(fixture);
    const { t, provider, step, armNonce } = f;
    provider.read.mockRejectedValueOnce(expired());
    await t.planning.recoverText(t.context);
    const execute = vi.spyOn(t.db, "$executeRaw");
    const writes = vi.spyOn(t.artifacts, "writeTextSpool");
    let foreignId: string | undefined;
    provider.read.mockImplementationOnce(async () => {
      const row = await workRow(f);
      foreignId = row.directorCollections[0]!;
      const record = readDirectorRecord(foreignId, row.directorReaderIdentities);
      await t.db.textRecoveryWork.update({
        where: workWhere(f),
        data: {
          directorReaderIdentities: {
            [foreignId]: {
              ...record,
              reader: {
                incarnation: randomUUID(),
                pid: process.pid,
                platform: process.platform,
              },
            },
          },
        },
      });
      execute.mockRejectedValueOnce(new Error("finalization connection lost"));
      writes.mockRejectedValueOnce(new Error("initial ack PUT timeout"));
      return { status: "pending" };
    });
    try {
      await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
    } finally {
      execute.mockRestore();
      writes.mockRestore();
    }
    expect((await workRow(f)).directorCollections).toEqual([foreignId]);
    const ack = `runs/text-evidence/${step.id}/${armNonce}/collection-control/${foreignId}.json`;
    expect((await t.artifacts.readTextSpool(t.context, ack)).toString()).toBe("unwritten");
    provider.read.mockResolvedValueOnce(terminal());
    await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
    await expect(t.control.abandonTerminalText(t.context, t.run.id, step.id)).rejects.toThrow();

    await t.engine.recover({ settlementsOnly: true });
    await confirmOnce(f);
    await t.engine.recover({ settlementsOnly: true });
    const reads = vi.spyOn(t.artifacts, "readTextSpool");
    await t.engine.recover({ settlementsOnly: true });
    expect(reads).not.toHaveBeenCalled();
    expect(provider.read.mock.calls.map(([id]) => id)).toEqual([googleId, googleId, googleId]);
    expect(provider.post).toHaveBeenCalledOnce();
  });

  it("settles a result PUT already issued before exit, even after owner confirmation and provider 410", async () => {
    const f = await acceptedDirector(fixture);
    const { t, provider, step, armNonce } = f;
    provider.finish();
    const handedOff = Promise.withResolvers<string>();
    const finishPut = Promise.withResolvers<void>();
    const write = t.artifacts.writeTextSpool.bind(t.artifacts);
    const spy = vi
      .spyOn(t.artifacts, "writeTextSpool")
      .mockImplementation(delayFirstResult(write, handedOff, finishPut));
    const original = t.planning.recoverText(t.context);
    let id: string;
    try {
      const key = await Promise.race([
        handedOff.promise,
        original.then(() => {
          throw new Error("Result PUT was not reached");
        }),
      ]);
      id = key.split("/").at(-1)!.slice(0, -5);
      await proveExit(f, id);
      provider.read.mockRejectedValueOnce(expired());
      await t.engine.recover({ settlementsOnly: true });
      await expect(t.artifacts.readTextSpool(t.context, key)).rejects.toBeInstanceOf(
        StorageObjectNotFoundError,
      ); // Exit never writes into the result slot.
      expect(readDirectorRecord(id, (await workRow(f)).directorReaderIdentities)).toMatchObject({
        lateReceiptOnly: true,
      });
      provider.read.mockResolvedValueOnce(terminal());
      await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
      await confirmOnce(f);
      provider.read.mockRejectedValue(expired());
    } finally {
      finishPut.resolve();
      await original;
      spy.mockRestore();
    }
    await makeLateWatchDue(f, id!);
    await t.engine.recover({ settlementsOnly: true });
    await t.engine.recover({ settlementsOnly: true });
    await confirmOnce(f);
    expect(await provider.step()).toMatchObject({
      id: step.id,
      providerJobId: googleId,
      costMinor: 17,
      output: { output: expect.any(Array), usage: { output_tokens: 15 } },
    });
    expect(await t.store.get(t.context, t.run.id)).toMatchObject({ state: "CANCELED" });
    expect(
      await t.db.textAttemptEvidence.count({
        where: { attemptId: step.id, nonce: armNonce, kind: "SUCCEEDED" },
      }),
    ).toBe(1);
    expect(await t.db.textRecoveryWork.count({ where: { attemptId: step.id } })).toBe(0);
    expect(provider.read.mock.calls.map(([providerId]) => providerId)).toEqual([
      googleId,
      googleId,
      googleId,
    ]);
    expect(provider.post).toHaveBeenCalledOnce();
  });

  it("caps the readers visited within one attempt and rotates past unresolved head tokens", async () => {
    const f = await acceptedDirector(fixture);
    const { t, step, armNonce, provider } = f;
    provider.read.mockRejectedValueOnce(expired());
    await t.planning.recoverText(t.context);
    const ids: string[] = [];
    try {
      for (let i = 0; i < 5; i++) {
        const id = await startDirectorCollection(t.db, t.context, step, armNonce);
        await authorizeDirectorCollection(t.db, t.context, step, armNonce, id);
        ids.push(id);
      }
      const spool = vi.spyOn(t.artifacts, "readTextSpool");
      const probed = (): string[] =>
        Array.from(
          new Set(spool.mock.calls.flatMap(([, key]) => ids.filter((id) => key.includes(id)))),
        );
      for (const expected of [
        [0, 1],
        [2, 3],
        [0, 4],
      ]) {
        spool.mockClear();
        await t.engine.recover({ settlementsOnly: true });
        expect(probed().sort()).toEqual(expected.map((i) => ids[i]!).sort());
      }
    } finally {
      for (const id of ids) stopDirectorReader(id);
    }
    expect(provider.read).toHaveBeenCalledOnce();
  });
});

type Fixture = { t: Tenant; provider: ReturnType<typeof nativeFor>; step: Step; armNonce: string };

async function acceptedDirector(fixture: ReturnType<typeof runsFixture>): Promise<Fixture> {
  const t = await fixture.tenant("L2", 30, narrator, false);
  const provider = nativeFor(t);
  bindMedia(t, provider.native);
  const job = t.runs.job(t.context, t.run.id);
  await t.engine.process(job);
  expect(await t.engine.process(job)).toBe(12_000);
  const step = await provider.step();
  const accepted = await t.db.textAttemptEvidence.findFirstOrThrow({
    where: { attemptId: step.id, kind: "DIRECTOR_ACCEPTED" },
  });
  await t.control.cancel(t.context, t.run.id);
  if (!accepted.nonce) throw new Error("Missing fixture arm");
  return { t, provider, step, armNonce: accepted.nonce };
}

function expired(): ProviderFailure {
  return new ProviderFailure("INVALID", true, 0, { status: 410 });
}

function terminal(): {
  status: "terminal-without-output";
  providerStatus: "failed";
  usage: { output_tokens: number };
} {
  return {
    status: "terminal-without-output",
    providerStatus: "failed",
    usage: { output_tokens: 0 },
  };
}

function workWhere({ t, step }: Fixture): {
  workspaceId_attemptId: { workspaceId: string; attemptId: string };
} {
  return { workspaceId_attemptId: { workspaceId: t.context.workspaceId, attemptId: step.id } };
}

function workRow(f: Fixture): ReturnType<Tenant["db"]["textRecoveryWork"]["findUniqueOrThrow"]> {
  return f.t.db.textRecoveryWork.findUniqueOrThrow({ where: workWhere(f) });
}

async function proveExit(f: Fixture, id: string): Promise<void> {
  const { t, step, armNonce } = f;
  const record = readDirectorRecord(id, (await workRow(f)).directorReaderIdentities);
  if (!record?.reader) throw new Error("Expected authorized reader identity");
  await recordDirectorReaderExit(t.db, {
    workspaceId: step.workspaceId,
    attemptId: step.id,
    collectionId: id,
    armNonce,
    dispatchKey: step.idempotencyKey,
    observedAt: new Date().toISOString(),
    source: "supervisor-exit",
    reader: record.reader,
    actor: "operator",
    reference: "fixture verified reader process exited with storage request in flight",
  });
}

async function makeLateWatchDue(f: Fixture, id: string): Promise<void> {
  const { t, step } = f;
  await t.db.$executeRaw`
    UPDATE text_recovery_work SET director_reader_identities = jsonb_set(
      director_reader_identities, ARRAY[${id}::text, 'retryAt'], '"2000-01-01T00:00:00.000Z"')
    WHERE workspace_id = ${step.workspaceId}::uuid AND attempt_id = ${step.id}::uuid
  `;
}

async function confirmOnce({ t, step }: Fixture): Promise<void> {
  await t.control.abandonTerminalText(t.context, t.run.id, step.id);
  await t.control.abandonTerminalText(t.context, t.run.id, step.id);
  expect(
    await t.db.textAttemptEvidence.count({
      where: { workspaceId: step.workspaceId, attemptId: step.id, kind: "OWNER_CONFIRMED" },
    }),
  ).toBe(1);
  expect(
    await t.db.usageReservation.findMany({
      where: { workspaceId: step.workspaceId, correlationId: step.id },
    }),
  ).toMatchObject([{ status: "COMMITTED", committedMinor: 17n }]);
  expect(
    await t.db.textAttemptProjection.findFirstOrThrow({
      where: { workspaceId: step.workspaceId, attemptId: step.id },
    }),
  ).toMatchObject({ reservedMinor: 0, netMinor: 17 });
}

function delayFirstResult(
  write: Tenant["artifacts"]["writeTextSpool"],
  handedOff: PromiseWithResolvers<string>,
  finishPut: PromiseWithResolvers<void>,
): Tenant["artifacts"]["writeTextSpool"] {
  let delayed = false;
  return async (...args): Promise<void> => {
    if (!delayed && args[1].includes("/collections/")) {
      delayed = true;
      handedOff.resolve(args[1]);
      await finishPut.promise;
    }
    await write(...args);
  };
}
