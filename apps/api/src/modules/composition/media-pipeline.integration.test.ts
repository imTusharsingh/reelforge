import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Artifact } from "../runs/runs.types.js";
import { AssemblyManifestSchema } from "@reelforge/contracts";
import { runsFixture, generating } from "../runs/runs.fixture.js";
import { captureShotReceipt } from "../usage-budget/run-billing.js";
import { mediaPipeline } from "./media-pipeline.fixture.js";

describe.skipIf(
  !process.env.DATABASE_URL ||
    !existsSync(process.env.FFMPEG_PATH ?? "/usr/bin/ffmpeg") ||
    !existsSync(process.env.FFPROBE_PATH ?? "/usr/bin/ffprobe"),
)("V5 real offline video assembly on fake providers", () => {
  const fixture = runsFixture();
  beforeEach(() => {
    for (const key of ["VIDEO", "IMAGE", "TEXT", "TTS", "MUSIC"])
      vi.stubEnv(`GEMINI_${key}_MODEL`, `fixture-${key}`);
    vi.stubEnv("XAI_VIDEO_MODEL", "fixture-fallback");
  });
  afterEach(() => vi.unstubAllEnvs());
  const pipeline = (
    hardCapMinor: number,
    shotCount?: number,
    outage?: boolean,
  ): ReturnType<typeof mediaPipeline> => mediaPipeline(fixture, hardCapMinor, shotCount, outage);
  it("rejects a 330-cent plan before the first video submission", async () => {
    const { t, native } = await pipeline(330);
    await expect(generating(t)).resolves.toMatchObject({
      state: "SCRIPTING",
      pauseReason: "BUDGET_CAP",
    });
    expect(native.submitted).toHaveLength(0);
    expect(
      await t.db.videoRunStep.findFirstOrThrow({
        where: { runId: t.run.id, key: "media:text:director" },
      }),
    ).toMatchObject({ state: "SUCCEEDED" });
    expect(await t.db.budgetEnvelope.count({ where: { runId: t.run.id } })).toBe(0);
  }, 180000);
  it("rejects three ten-second shots when the generated reference takes the plan past 353 cents", async () => {
    const { t, native } = await pipeline(353, 3);
    await expect(generating(t)).resolves.toMatchObject({
      state: "SCRIPTING",
      pauseReason: "BUDGET_CAP",
    });
    expect(native.submitted).toHaveLength(0);
    expect(await t.db.budgetEnvelope.count({ where: { runId: t.run.id } })).toBe(0);
  }, 180000);

  it("funds three clips, assembly and one paid critic at exactly 357 cents", async () => {
    const { t, native } = await pipeline(357, 3);
    await generating(t);
    const where = { runId: t.run.id };
    const envelope = (): ReturnType<typeof t.db.budgetEnvelope.findFirstOrThrow> =>
      t.db.budgetEnvelope.findFirstOrThrow({ where });
    expect(await envelope()).toMatchObject({
      baseEstimateMinor: 357,
      reshootReserveMinor: 0,
      spentMinor: 56,
    });
    const charges = await t.db.videoRunStep.findMany({
      where: { ...where, key: { startsWith: "media:" } },
    });
    expect(charges.map(({ output }) => output)).toMatchObject(
      Array(5).fill({ budgetAccounted: true }),
    );
    // A historical sync could already have added the unmarked text calls a second time.
    await t.db.budgetEnvelope.updateMany({ where, data: { spentMinor: 107 } });
    const shots = await t.db.videoRunStep.findMany({
      where: { ...where, key: { startsWith: "shot-" } },
      orderBy: { key: "asc" },
    });
    for (const shot of shots) await t.engine.process(t.runs.job(t.context, t.run.id, shot.id));
    expect(native.submitted).toHaveLength(3);
    expect(await envelope()).toMatchObject({ spentMinor: 278, reservedMinor: 54 });
    for (let advance = 0; advance < 3; advance++)
      await t.engine.process(t.runs.job(t.context, t.run.id));
    expect((await t.store.get(t.context, t.run.id)).state).toBe("AWAITING_APPROVAL");
    expect(
      await t.db.videoRunStep.findMany({ where: { ...where, key: "media:text:critic:1" } }),
    ).toMatchObject([{ state: "SUCCEEDED", costMinor: 17 }]);
    const ledger = await t.db.usageReservation.aggregate({
      where: { workspaceId: t.run.workspaceId, status: "COMMITTED" },
      _sum: { committedMinor: true },
    });
    expect(ledger._sum.committedMinor).toBe(303n);
    expect(await envelope()).toMatchObject({ spentMinor: 303, reservedMinor: 54 });
  }, 180000);

  it("reprices a pre-dispatch primary outage and submits the pinned frames to xAI once", async () => {
    const { t, native } = await pipeline(800, 3, true);
    await generating(t);
    const where = { runId: t.run.id, key: "shot-0" };
    const first = await t.db.videoRunStep.findFirstOrThrow({ where });
    await t.engine.process(t.runs.job(t.context, t.run.id, first.id));
    const retry = await t.db.videoRunStep.findFirstOrThrow({ where: { ...where, attempt: 2 } });
    const job = t.runs.job(t.context, t.run.id, retry.id);
    await t.engine.process(job);
    await t.engine.process(job);
    expect(native.submitted).toMatchObject([
      {
        key: `${retry.idempotencyKey}:xai`,
        body: {
          image: { url: expect.stringContaining("data:image/") },
          reference_images: [{ url: expect.stringContaining("data:image/") }],
        },
      },
    ]);
    expect(await t.db.videoRunStep.findUniqueOrThrow({ where: { id: retry.id } })).toMatchObject({
      state: "SUCCEEDED",
      costMinor: 142,
      output: { receiptBudget: { admittedMinor: 178, bufferMinor: 36 } },
    });
    expect(
      await t.db.budgetEnvelope.findFirstOrThrow({ where: { runId: t.run.id } }),
    ).toMatchObject({ route: "FALLBACK", baseEstimateMinor: 629 });
  }, 180000);

  it("plans, generates six real clips, chains frames, assembles voice/music/captions and writes a complete <=$8 manifest", async () => {
    const { t, native, paid, renderer, assembly } = await pipeline(800);
    await generating(t);
    expect(
      await t.db.budgetEnvelope.findFirstOrThrow({ where: { runId: t.run.id } }),
    ).toMatchObject({
      baseEstimateMinor: 404,
      reshootReserveMinor: 119,
    });
    const steps = await t.store.scoped(t.context).videoRunStep.findMany({
      where: { runId: t.run.id, key: { startsWith: "shot-" } },
      orderBy: { key: "asc" },
    });
    for (const step of steps) await t.engine.process(t.runs.job(t.context, t.run.id, step.id));
    expect(native.submitted).toHaveLength(6);
    const settled = await t.db.videoRunStep.findMany({
      where: { id: { in: steps.map((step) => step.id) } },
    });
    const charged = new Map(
      settled.map((step) => [step.idempotencyKey + ":gemini", step.costMinor]),
    );
    for (const { key, body } of native.submitted) {
      const { response_format } = body as { response_format: { duration: string } };
      expect(charged.get(key!)).toBe(7 * Number(response_format.duration.slice(0, -1)));
    }
    const render = renderer.render.bind(renderer);
    const rendering = vi.spyOn(renderer, "render").mockImplementationOnce(async (input) => {
      const result = await render(input);
      const receipt = input.clips[0]!.receipt;
      const shot = await t.db.videoRunStep.findUniqueOrThrow({ where: { id: steps[0]!.id } });
      await captureShotReceipt(t.store, paid, t.context, shot, {
        ...receipt,
        costBasis: "BILLED",
        seconds: receipt.seconds + 1,
        costMinor: receipt.costMinor + 7,
        media: null,
        providerDurationSeconds: null,
      });
      return result;
    });
    await t.engine.process(t.runs.job(t.context, t.run.id));
    await t.engine.process(t.runs.job(t.context, t.run.id));
    const original = await assembly.artifacts(t.context, t.run);
    const cover = original.find((artifact) => artifact.contentType === "image/jpeg");
    expect(cover).toMatchObject({ kind: "refs", expiresAt: null });
    const read = async (
      artifacts: Artifact[],
    ): Promise<ReturnType<typeof AssemblyManifestSchema.parse>> => {
      const descriptor = artifacts.find((a) => a.kind === "manifest")!;
      const bytes = await t.storage.getObject({
        workspaceId: t.context.workspaceId,
        objectKey: descriptor.objectKey,
      });
      expect(bytes.length).toBe(descriptor.byteSize);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(descriptor.checksumSha256);
      return AssemblyManifestSchema.parse(JSON.parse(bytes.toString()));
    };
    const before = await read(original);
    const receipt = before.receipts.find((item) => item.key === steps[0]!.key)!;
    expect(receipt.costMinor).toBe(rendering.mock.calls[0]![0].clips[0]!.receipt.costMinor + 7);
    const late = {
      ...receipt,
      costBasis: "BILLED" as const,
      costMinor: receipt.costMinor + 14,
      seconds: receipt.seconds + 2,
      media: null,
      providerDurationSeconds: null,
    };
    const shot = await t.db.videoRunStep.findUniqueOrThrow({ where: { id: steps[0]!.id } });
    const put = vi.spyOn(t.artifacts, "put");
    await captureShotReceipt(t.store, paid, t.context, shot, late);
    await captureShotReceipt(t.store, paid, t.context, shot, late);
    const pending = await t.db.videoRunStep.findFirstOrThrow({
      where: { runId: t.run.id, key: "ASSEMBLING" },
    });
    expect(t.artifacts.descriptors(pending.output).some((a) => a.kind === "manifest")).toBe(false);
    put.mockRejectedValueOnce(new Error("manifest storage offline"));
    await expect(assembly.execute(t.context, t.run, t.brief)).rejects.toMatchObject({
      code: "ASSEMBLY_MANIFEST_PENDING",
      retryable: true,
    });
    const artifacts = await assembly.execute(t.context, t.run, t.brief);
    const manifest = await read(artifacts);
    const descriptor = artifacts.find((a) => a.kind === "manifest")!;
    expect(descriptor.objectKey).not.toBe(original.find((a) => a.kind === "manifest")!.objectKey);
    expect(manifest.receipts).toEqual(
      before.receipts.map((item) =>
        item === receipt
          ? { ...item, costBasis: "BILLED", costMinor: late.costMinor, seconds: late.seconds }
          : item,
      ),
    );
    expect(manifest.totalCostMinor).toBe(before.totalCostMinor + 14);
    expect(manifest.totalCostMinor).toBe(
      manifest.receipts.reduce((sum, item) => sum + item.costMinor, 0),
    );
    const request = await t.db.providerRequest.findFirstOrThrow({
      where: { workspaceId: t.context.workspaceId, correlationId: shot.id },
    });
    expect(request.actualCost?.mul(100).toNumber()).toBe(late.costMinor);
    expect(artifacts.filter((a) => a.kind !== "manifest")).toEqual(
      original.filter((a) => a.kind !== "manifest"),
    );
    expect(manifest.videoChecksumSha256).toBe(before.videoChecksumSha256);
    expect(manifest.videoChecksumSha256).toBe(
      artifacts.find((a) => a.kind === "final")!.checksumSha256,
    );
    const stage = await t.db.videoRunStep.findFirstOrThrow({
      where: { runId: t.run.id, key: "ASSEMBLING" },
    });
    expect(stage.output).toMatchObject({
      storageArtifacts: artifacts,
      result: { storageArtifacts: artifacts },
    });
    expect(put.mock.calls.map(([, kind]) => kind)).toEqual(["manifest", "manifest"]);
    expect(manifest.durationSeconds).toBe(30);
    expect(manifest.totalCostMinor).toBeLessThanOrEqual(800);
    expect(manifest.receipts.filter((receipt) => receipt.key.startsWith("shot-"))).toHaveLength(6);
    expect(manifest.promptVersions).toHaveLength(3);
    expect(native.submitted).toHaveLength(6);
    native.submitted.forEach((call, index) => {
      const frame = { type: "image", mime_type: "image/png", data: expect.any(String) };
      expect(call).toMatchObject({
        key: `${steps[index]!.idempotencyKey}:gemini`,
        body: { input: [frame, frame, ...(index ? [frame] : []), { type: "text" }] },
      });
    });
    const receipts = await t.db.providerRequest.findMany({
      where: { workspaceId: t.context.workspaceId },
    });
    expect(receipts.every((row) => !row.providerId.includes("stub"))).toBe(true);
    expect(receipts.reduce((sum, row) => sum + Number(row.actualCost ?? 0), 0)).toBeLessThanOrEqual(
      8,
    );
    expect(
      (await assembly.execute(t.context, t.run, t.brief)).map(
        (artifact) => artifact.checksumSha256,
      ),
    ).toEqual(artifacts.map((artifact) => artifact.checksumSha256));
    expect(rendering).toHaveBeenCalledOnce();
  }, 180000);
});
