import { expect } from "vitest";
import { ProviderFailure } from "@reelforge/ai-providers";
import type { runsFixture, Tenant } from "../runs/runs.fixture.js";
import type { Step } from "../runs/runs.types.js";
import { recordDirectorReaderExit } from "../usage-budget/text-director-operator.js";
import { readDirectorRecord } from "../usage-budget/text-director-intent.js";
import { nativeFor, narrator } from "./director-background.fixture.js";
import { bindMedia } from "./media-bindings.fixture.js";
type Fixture = {
  t: Tenant;
  access: ReturnType<typeof bindMedia>["access"];
  provider: ReturnType<typeof nativeFor>;
  step: Step;
  armNonce: string;
};

export async function acceptedDirector(fixture: ReturnType<typeof runsFixture>): Promise<Fixture> {
  const t = await fixture.tenant("L2", 30, narrator, false);
  const provider = nativeFor(t);
  const { access } = bindMedia(t, provider.native);
  const job = t.runs.job(t.context, t.run.id);
  await t.engine.process(job);
  expect(await t.engine.process(job)).toBe(12_000);
  const step = await provider.step();
  const accepted = await t.db.textAttemptEvidence.findFirstOrThrow({
    where: { attemptId: step.id, kind: "DIRECTOR_ACCEPTED" },
  });
  await t.control.cancel(t.context, t.run.id);
  if (!accepted.nonce) throw new Error("Missing fixture arm");
  return { t, access, provider, step, armNonce: accepted.nonce };
}

export function expired(): ProviderFailure {
  return new ProviderFailure("INVALID", true, 0, { status: 410 });
}

export function terminal(): {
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

export function workWhere({ t, step }: Fixture): {
  workspaceId_attemptId: { workspaceId: string; attemptId: string };
} {
  return { workspaceId_attemptId: { workspaceId: t.context.workspaceId, attemptId: step.id } };
}

export function workRow(
  f: Fixture,
): ReturnType<Tenant["db"]["textRecoveryWork"]["findUniqueOrThrow"]> {
  return f.t.db.textRecoveryWork.findUniqueOrThrow({ where: workWhere(f) });
}

export async function proveExit(f: Fixture, id: string): Promise<void> {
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

export async function makeLateWatchDue(f: Fixture, id: string): Promise<void> {
  const { t, step } = f;
  await t.db.$executeRaw`
    UPDATE text_recovery_work SET director_reader_identities = jsonb_set(
      director_reader_identities, ARRAY[${id}::text, 'retryAt'], '"2000-01-01T00:00:00.000Z"')
    WHERE workspace_id = ${step.workspaceId}::uuid AND attempt_id = ${step.id}::uuid
  `;
}

export async function confirmOnce({ t, step }: Fixture): Promise<void> {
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

export function delayFirstResult(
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
