import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AssemblyManifestSchema,
  QualityRubricSchema,
  type QualityRubric,
} from "@reelforge/contracts";
import { report } from "../autonomy/autonomy.fixture.js";
import { saveAssemblyOutput } from "../composition/assembly-archive.js";
import { shotReceipts } from "../composition/assembly-receipts.js";
import { bindAssembly, expectStopped } from "../orchestration/assembly-recovery.fixture.js";
import { runsFixture, type Tenant } from "../runs/runs.fixture.js";
import type { Artifact, Run, Step } from "../runs/runs.types.js";
import { CriticStep } from "./critic.step.js";
import { criticTextPort } from "./critic-text-port.js";
import type { RunCritic } from "./run-critic.js";

const fixture = runsFixture();
const narrator = { providerId: "gemini", voiceId: "narrator", language: "English", pace: 1 };
const rubric = { hook: 9, coherence: 9, artifacts: 9, captionSync: 9, briefFit: 9, policy: 10 };

type Bindings = Awaited<ReturnType<typeof bindAssembly>>;

async function archive(t: Tenant, run: Run): Promise<{ savedId: string; descriptor: Artifact }> {
  const db = t.store.scoped(t.context);
  const final = await t.artifacts.put(t.context, "final", Buffer.from("saved MP4"), "video/mp4");
  const budget = await db.budgetEnvelope.findFirstOrThrow({ where: { runId: run.id } });
  const manifest = AssemblyManifestSchema.parse({
    schemaVersion: "1.0",
    workspaceId: run.workspaceId,
    runId: run.id,
    briefId: t.brief.id,
    briefVersion: t.brief.version,
    durationSeconds: 30,
    width: 1080,
    height: 1920,
    fps: 24,
    videoCodec: "h264",
    narrationLanguage: "English",
    receipts: await shotReceipts(db, run.id),
    words: [{ text: "One", start: 0, end: 0.5 }],
    promptVersions: [{}],
    totalCostMinor: budget.spentMinor,
    videoChecksumSha256: final.checksumSha256,
  });
  const descriptor = await t.artifacts.put(
    t.context,
    "manifest",
    Buffer.from(JSON.stringify(manifest)),
    "application/json",
  );
  await saveAssemblyOutput(db, run, run.revision, [final, descriptor]);
  const saved = await db.videoRunStep.findFirstOrThrow({
    where: { runId: run.id, key: "local:assembly" },
  });
  // The original cut was rendered before the old worker completed its empty request.
  await db.videoRunStep.updateMany({
    where: { id: saved.id },
    data: { createdAt: new Date(0) },
  });
  return { savedId: saved.id, descriptor };
}

function stubCritic(
  t: Tenant,
  { native, media, run }: Bindings,
): {
  provider: ReturnType<typeof vi.spyOn>;
  review: (attempt: number) => Promise<{
    output: QualityRubric;
    providerJobId: string;
    usage: Record<string, unknown>;
  }>;
} {
  const provider = vi
    .spyOn(native.text, "completePaid")
    .mockImplementation(async (spec, dispatchKey, sent) => {
      await sent?.();
      return {
        output: spec.parse(rubric),
        providerJobId: "critic-original",
        dispatchKey,
        usage: {},
      };
    });
  return {
    provider,
    review: (attempt) =>
      criticTextPort({ ...media, context: t.context, run, attempt }).complete(
        { prompt: "Review the saved cut", parse: QualityRubricSchema.parse, jsonSchema: {} },
        "fixture-critic",
      ),
  };
}

async function completeReshoot(t: Tenant, run: Run): Promise<Step> {
  const db = t.store.scoped(t.context);
  await db.budgetEnvelope.updateMany({
    where: { runId: run.id },
    data: { reshootReserveMinor: 200 },
  });
  const source = await db.videoRunStep.findFirstOrThrow({
    where: { runId: run.id, key: "shot-0", state: "SUCCEEDED" },
  });
  const id = await t.control.reshoot(t.context, run.id, 0, source.id);
  if (!id) throw new Error("Fixture reshoot was not admitted");
  // The initial fixture port generates and settles the replacement, without a live provider.
  delete t.generation.resolvePorts;
  await t.engine.process(t.runs.job(t.context, run.id, id));
  const replacement = await db.videoRunStep.findFirstOrThrow({ where: { id } });
  expect(replacement).toMatchObject({ state: "SUCCEEDED", costMinor: expect.any(Number) });
  // Isolate the new worker's first Critic invocation after the completed reshoot.
  await db.videoRun.updateMany({ where: { id: run.id }, data: { state: "CRITIC" } });
  return replacement;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.skipIf(!process.env.DATABASE_URL)("pre-upgrade critic reconciliation", () => {
  it.each([1, 2])("replays a completed empty re-edit with critic %i already paid", async (paid) => {
    const t = await fixture.tenant("L2", 30, narrator);
    const bindings = await bindAssembly(t, "CRITIC");
    const { run, media, job, restart } = bindings;
    const db = t.store.scoped(t.context);
    const { savedId } = await archive(t, run);
    const edit = await db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "REEDIT" },
    });
    await db.videoRunStep.create({
      data: {
        workspaceId: run.workspaceId,
        runId: run.id,
        key: "CRITIC",
        idempotencyKey: `${run.id}:CRITIC:1`,
        state: "RUNNING",
        input: {},
      },
    });
    const assembly = vi.spyOn(media.renderer, "render");
    const { provider, review } = stubCritic(t, bindings);
    if (paid === 1) await db.videoRunStep.deleteMany({ where: { id: edit.id } });
    await expect(review(paid)).resolves.toMatchObject({ output: rubric });
    if (paid === 1)
      await db.videoRunStep.create({
        data: {
          workspaceId: edit.workspaceId,
          runId: edit.runId,
          key: edit.key,
          idempotencyKey: edit.idempotencyKey,
          state: "SUCCEEDED",
          input: {},
        },
      });
    const previous = await db.budgetEnvelope.findFirstOrThrow({ where: { runId: run.id } });
    const reconciled = vi.fn(async (_ctx, _run, _brief, _step, attempt: number) => {
      await review(attempt);
      return { report, redo: { shots: [] } };
    });
    new CriticStep(
      media.access.modules,
      () => ({ execute: reconciled }) as unknown as RunCritic,
    ).onModuleInit();

    await expect(restart().process(job)).resolves.toBeNull();
    expect(reconciled.mock.calls[0]?.[4]).toBe(2);
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      state: "AWAITING_APPROVAL",
      pauseReason: null,
    });
    expect(provider).toHaveBeenCalledOnce();
    expect(assembly).not.toHaveBeenCalled();
    expect(await db.videoRunStep.findFirstOrThrow({ where: { id: savedId } })).toMatchObject({
      key: "local:assembly",
      input: {},
    });
    expect(await db.budgetEnvelope.findFirstOrThrow({ where: { runId: run.id } })).toMatchObject({
      spentMinor: previous.spentMinor,
      reservedMinor: previous.reservedMinor,
    });
    expect(
      await db.videoRunStep.findMany({
        where: { runId: run.id, key: { startsWith: "media:text:critic:" } },
      }),
    ).toMatchObject([{ key: `media:text:critic:${paid}`, state: "SUCCEEDED" }]);
  });

  it.each(["missing", "corrupt", "unavailable"] as const)(
    "records a bounded outcome for a %s legacy manifest after a paid reshoot",
    async (failure) => {
      const t = await fixture.tenant("L2", 30, narrator);
      const bindings = await bindAssembly(t, "CRITIC");
      const { run, media, job, restart } = bindings;
      const db = t.store.scoped(t.context);
      const { savedId, descriptor } = await archive(t, run);
      const { provider, review } = stubCritic(t, bindings);
      await review(2);
      const priorCritic = await db.videoRunStep.findFirstOrThrow({
        where: { runId: run.id, key: "media:text:critic:2", state: "SUCCEEDED" },
      });
      const replacement = await completeReshoot(t, run);
      const budget = await db.budgetEnvelope.findFirstOrThrow({ where: { runId: run.id } });
      const render = vi.spyOn(media.renderer, "render");
      const retry = failure === "unavailable";
      const object = { workspaceId: run.workspaceId, objectKey: descriptor.objectKey };
      if (failure === "missing") await t.storage.deleteObject(object);
      if (failure === "corrupt")
        await t.storage.putObject({
          ...object,
          body: Buffer.from("damaged"),
          contentType: "application/json",
        });
      const original = t.storage.getObject.bind(t.storage);
      const read = vi.spyOn(t.storage, "getObject").mockImplementation((input) => {
        if (retry && input.objectKey === object.objectKey)
          return Promise.reject(new Error("Storage offline"));
        return original(input);
      });
      const critic = vi.fn(() => {
        throw new Error("Unexpected new critic");
      });
      new CriticStep(media.access.modules, critic).onModuleInit();
      if (retry) {
        for (const delay of [5000, 15000]) {
          await expect(restart().process(job)).resolves.toBe(delay);
          expect(await t.store.get(t.context, run.id)).toMatchObject({
            state: "CRITIC",
            pauseReason: null,
          });
        }
      }
      await expect(restart().process(job)).resolves.toBeNull();
      const code = retry ? "LOCAL_RENDER_RETRIES_EXHAUSTED" : "ASSEMBLY_MANIFEST_INVALID";
      await expectStopped(t, run, restart, job, code, retry ? 3 : 1);
      expect(
        (await t.store.events(t.context, run.id, 0))
          .filter((event) => event.type === "assembly_local_failure")
          .map((event) => event.payload),
      ).toMatchObject(
        retry
          ? [
              { code: "ASSEMBLY_MANIFEST_PENDING", retryInMs: 5000 },
              { code: "ASSEMBLY_MANIFEST_PENDING", retryInMs: 15000 },
              { code, retryInMs: null },
            ]
          : [{ code, retryInMs: null }],
      );
      expect(
        read.mock.calls.filter(([input]) => input.objectKey === object.objectKey),
      ).toHaveLength(retry ? 3 : 1);
      expect(await db.videoRunStep.findFirstOrThrow({ where: { id: replacement.id } })).toEqual(
        replacement,
      );
      expect(await db.videoRunStep.findFirstOrThrow({ where: { id: priorCritic.id } })).toEqual(
        priorCritic,
      );
      expect(await db.videoRunStep.findFirstOrThrow({ where: { id: savedId } })).toMatchObject({
        key: "local:assembly",
      });
      expect(await db.budgetEnvelope.findFirstOrThrow({ where: { runId: run.id } })).toEqual(
        budget,
      );
      expect(critic).not.toHaveBeenCalled();
      expect(provider).toHaveBeenCalledOnce();
      expect(render).not.toHaveBeenCalled();
    },
    20000,
  );
});
