import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import {
  preparedRecoveryBatchSize,
  textRecoveryBatchSize,
} from "../usage-budget/text-attempt-recovery.js";
import { WorkspaceRepository } from "../workspace/workspace.repository.js";
import { WorkspaceService } from "../workspace/workspace.service.js";
import { runsFixture } from "./runs.fixture.js";
import type { Tenant } from "./runs.fixture.js";
import { RunsStore } from "./runs.store.js";
import type { Step } from "./runs.types.js";
import { WakeQueue } from "./wake/wake-queue.js";
import {
  invocation,
  accepted,
  runtimeFixture,
  snapshot,
  socketReset,
} from "./text-attempt-runtime.fixture.js";

const fixture = runsFixture();
afterEach(() => vi.unstubAllEnvs());

it.skipIf(!process.env.DATABASE_URL).each([false, true])(
  "bootstraps a raw late rejection from a settled retired arm once (archived: %s)",
  async (archived) => {
    const { t, step, transport, before } = await lateCutoverRejection();
    expect(before.journal.map(({ kind }) => kind)).toEqual(
      expect.arrayContaining(["OWNER_CONFIRMED", "SENDER_RETIRED"]),
    );
    expect(before.projection).toMatchObject({
      netMinor: 7,
      appliedSequence: before.journal.length,
    });

    if (archived)
      await new WorkspaceService(t.db, new WorkspaceRepository(t.db)).archive(t.context);
    t.store.useWakeOutbox = true;
    t.runs.queue = new WakeQueue(t.db);
    const enqueue = vi.spyOn(t.runs.queue, "enqueue");
    const generation = vi.spyOn(t.generation, "process");
    await t.engine.recover();
    await t.engine.recover();
    const settled = await snapshot(t, step);
    expect(settled.journal.filter(({ kind }) => kind === "REJECTED")).toHaveLength(1);
    expect(settled.projection).toMatchObject({ netMinor: 0, grossMinor: 0, reservedMinor: 0 });
    expect(settled.reservations).toMatchObject([{ committedMinor: 0n }]);
    expect(settled.budget).toMatchObject({ spentMinor: 0, reservedMinor: 0 });
    const reads = vi.spyOn(t.artifacts, "readTextSpool");
    await t.engine.recover();
    expect(reads).not.toHaveBeenCalled();
    expect(await snapshot(t, step)).toEqual(settled);
    expect(transport).toHaveBeenCalledOnce();
    expect(enqueue).not.toHaveBeenCalled();
    expect(generation).not.toHaveBeenCalled();
    expect(await t.db.runWake.count({ where: { workspaceId: step.workspaceId } })).toBe(0);
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "bounds the first tenant and rotates unresolved work so the other tenant settles immediately",
  async () => {
    const first = await lateCutoverRejection();
    const peer = await lateCutoverRejection(first.t.storage);
    const { t, accounts } = first;
    await seedOlderUnresolvedWork(t, accounts);
    const tail = await seedPreparations(t, accounts);
    vi.spyOn(t.store, "listRecoveryWorkspaces").mockImplementation(async () => {
      const workspaces = await RunsStore.prototype.listRecoveryWorkspaces.call(t.store);
      return [first, peer].map(({ t: tenant }) =>
        workspaces.find(({ id }) => id === tenant.context.workspaceId)!,
      );
    });
    const reads = vi.spyOn(t.artifacts, "readTextSpool");
    const preparedProbes = (): string[] =>
      reads.mock.calls
        .filter(
          ([context, key]) =>
            context.workspaceId === t.context.workspaceId &&
            key.endsWith("/prepared/NOT_DISPATCHED.json"),
        )
        .map(([, key]) => key.split("/")[2]!);
    const beforeRevision = (await t.store.get(t.context, tail.runId)).revision;
    await t.engine.recover({ settlementsOnly: true });
    const firstTouched = new Set(
      reads.mock.calls
        .filter(
          ([context, key]) =>
            context.workspaceId === t.context.workspaceId &&
            !key.endsWith("/prepared/NOT_DISPATCHED.json"),
        )
        .map(([, key]) => key.split("/")[2]),
    );
    expect(firstTouched.size).toBe(textRecoveryBatchSize);
    expect(new Set(preparedProbes()).size).toBe(preparedRecoveryBatchSize);
    expect(preparedProbes()).not.toContain(tail.id);
    expect(firstTouched.has(first.step.id)).toBe(false);
    expect((await snapshot(t, first.step)).projection?.netMinor).toBe(7);
    expect((await snapshot(peer.t, peer.step)).projection?.netMinor).toBe(0);

    reads.mockClear();
    await t.engine.recover({ settlementsOnly: true });
    expect(preparedProbes()).toContain(tail.id);
    expect((await t.store.get(t.context, tail.runId)).revision).toBe(beforeRevision);
    const send = vi.fn(accepted());
    await accounts.dispatchTextAttempt(t.context, tail, invocation(tail, send));
    expect(send).toHaveBeenCalledOnce();
    expect((await snapshot(t, first.step)).projection?.netMinor).toBe(0);
    expect(
      (await snapshot(peer.t, peer.step)).journal.filter(({ kind }) => kind === "REJECTED"),
    ).toHaveLength(1);
    expect(first.transport).toHaveBeenCalledOnce();
    expect(peer.transport).toHaveBeenCalledOnce();
  },
  30000,
);

async function lateCutoverRejection(storage?: Tenant["storage"]): Promise<
  Awaited<ReturnType<typeof runtimeFixture>> & {
    before: Awaited<ReturnType<typeof snapshot>>;
    transport: ReturnType<typeof vi.fn<ReturnType<typeof socketReset>>>;
  }
> {
  const f = await runtimeFixture(fixture);
  const { t, accounts, step } = f;
  const transport = vi.fn(socketReset());
  await expect(
    accounts.dispatchTextAttempt(t.context, step, invocation(step, transport)),
  ).rejects.toThrow();
  await t.control.cancel(t.context, step.runId);
  await t.control.abandonTerminalText(t.context, step.runId, step.id);
  const before = await snapshot(t, step);
  const nonce = before.journal.find(({ kind }) => kind === "ARMED")?.nonce;
  if (!nonce) throw new Error("Missing historical arm nonce");
  await t.db.textRecoveryWork.deleteMany({ where: { attemptId: step.id } });
  // Use the preceding storage-only writer, not writeTextSpool's new database signal.
  await (storage ?? t.storage).putObject({
    workspaceId: t.context.workspaceId,
    objectKey: `runs/text-evidence/${step.id}/${nonce}/REJECTED.json`,
    contentType: "application/json",
    body: Buffer.from(
      JSON.stringify({
        kind: "REJECTED",
        data: { dispatchKey: step.idempotencyKey, httpStatus: 401, code: "UNAUTHENTICATED" },
      }),
    ),
  });
  expect(await t.db.textRecoveryWork.count({ where: { attemptId: step.id } })).toBe(0);
  await bootstrapTenant(t);
  expect(await t.db.textRecoveryWork.findFirst({ where: { attemptId: step.id } })).toMatchObject({
    hasSpool: true,
  });
  return { ...f, before, transport };
}

async function seedOlderUnresolvedWork(
  t: Tenant,
  accounts: Awaited<ReturnType<typeof runtimeFixture>>["accounts"],
): Promise<void> {
  for (let i = 0; i < textRecoveryBatchSize; i++) {
    const run = await t.runs.create(t.context, t.brief.id, randomUUID());
    await t.engine.process(t.runs.job(t.context, run.id));
    const live = await t.store.get(t.context, run.id);
    const step = await accounts.begin(
      t.context,
      live,
      "media:text:scriptwriter",
      {},
      7,
      "fixture-text",
      true,
    );
    await expect(
      accounts.dispatchTextAttempt(t.context, step, invocation(step, socketReset())),
    ).rejects.toThrow();
    await t.db.textRecoveryWork.updateMany({
      where: { workspaceId: t.context.workspaceId, attemptId: step.id },
      data: { lastProbedAt: new Date(0) },
    });
  }
}

async function seedPreparations(
  t: Tenant,
  accounts: Awaited<ReturnType<typeof runtimeFixture>>["accounts"],
): Promise<Step> {
  let tail: Step | undefined;
  for (let i = 0; i <= preparedRecoveryBatchSize; i++) {
    const run = await t.runs.create(t.context, t.brief.id, randomUUID());
    await t.engine.process(t.runs.job(t.context, run.id));
    const live = await t.store.get(t.context, run.id);
    tail = await accounts.begin(
      t.context,
      live,
      "media:text:scriptwriter",
      {},
      7,
      "fixture-text",
      true,
    );
    if (i < preparedRecoveryBatchSize)
      await t.db.textRecoveryWork.updateMany({
        where: { workspaceId: t.context.workspaceId, attemptId: tail.id },
        data: { lastProbedAt: new Date(0) },
      });
  }
  if (!tail) throw new Error("Missing prepared tail");
  return tail;
}

async function bootstrapTenant(t: Tenant): Promise<void> {
  const migration = await readFile(
    new URL(
      "../../../../../packages/database/prisma/migrations/20261204020000_bootstrap_text_recovery/migration.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const query = /^INSERT INTO text_recovery_work[\s\S]*?;/mu.exec(migration)?.[0];
  if (!query) throw new Error("Text recovery bootstrap statement not found");
  // Run the production inventory query restricted to this suite's isolated tenant.
  await t.db.$executeRawUnsafe(
    query.replace("\nGROUP BY", "\nWHERE e.workspace_id = $1::uuid\nGROUP BY"),
    t.context.workspaceId,
  );
}
