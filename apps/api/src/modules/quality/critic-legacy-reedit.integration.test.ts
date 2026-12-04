import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AssemblyManifestSchema,
  QualityRubricSchema,
  type QualityRubric,
} from "@reelforge/contracts";
import { report } from "../autonomy/autonomy.fixture.js";
import { saveAssemblyOutput } from "../composition/assembly-archive.js";
import { shotReceipts } from "../composition/assembly-receipts.js";
import { bindAssembly } from "../orchestration/assembly-recovery.fixture.js";
import { runsFixture, type Tenant } from "../runs/runs.fixture.js";
import type { Run } from "../runs/runs.types.js";
import { CriticStep } from "./critic.step.js";
import { criticTextPort } from "./critic-text-port.js";
import type { RunCritic } from "./run-critic.js";

const fixture = runsFixture();
const narrator = { providerId: "gemini", voiceId: "narrator", language: "English", pace: 1 };
const rubric = { hook: 9, coherence: 9, artifacts: 9, captionSync: 9, briefFit: 9, policy: 10 };

async function archive(t: Tenant, run: Run): Promise<string> {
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
  return saved.id;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.skipIf(!process.env.DATABASE_URL)("pre-upgrade critic reconciliation", () => {
  it.each([1, 2])("replays a completed empty re-edit with critic %i already paid", async (paid) => {
    const t = await fixture.tenant("L2", 30, narrator);
    const { run, native, media, job, restart } = await bindAssembly(t, "CRITIC");
    const db = t.store.scoped(t.context);
    const savedId = await archive(t, run);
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
    const review = (
      attempt: number,
    ): Promise<{
      output: QualityRubric;
      providerJobId: string;
      usage: Record<string, unknown>;
    }> =>
      criticTextPort({ ...media, context: t.context, run, attempt }).complete(
        { prompt: "Review the saved cut", parse: QualityRubricSchema.parse, jsonSchema: {} },
        "fixture-critic",
      );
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
});
