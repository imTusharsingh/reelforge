import { afterEach, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { ProviderKeys } from "../openai/provider-keys.js";
import { reclaimProviderKeys } from "../openai/provider-key-version.js";
import { TokenVault } from "../social-accounts/token-vault.js";
import { json } from "../runs/runs.types.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { PLANNING_MANIFEST_KEY } from "../runs/run-outcomes.js";
import { LocalAssemblyFailure } from "./local-assembly-failure.js";
import { atShotPlanning, alignFixture } from "./early-narration.fixture.js";
import { fixturePinnedAlignment } from "./media-recovery.fixture.js";

const fixture = runsFixture();
const database = Boolean(process.env.DATABASE_URL);
const ffmpeg =
  existsSync(process.env.FFMPEG_PATH ?? "/usr/bin/ffmpeg") &&
  existsSync(process.env.FFPROBE_PATH ?? "/usr/bin/ffprobe");
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it
  .skipIf(!database || !ffmpeg)
  .each(["eligible", "started-shot", "missing-pin", "expired-source"] as const)(
  "rechecks saved paid narration only when no shot has been started (saved state = %s)",
  async (scenario) => {
    const { t, run, job, native, bindings } = await atShotPlanning(fixture, 40, "L2", 45);
    const keys = new ProviderKeys(t.db, new TokenVault(randomBytes(32).toString("base64url")));
    const originalKey = "AIza" + "aK1".repeat(12);
    await keys.write(t.context, "gemini", { key: originalKey });
    const pins = await t.db.$transaction((tx) => keys.pinGenerationKeys(t.context, tx));
    await t.db.videoRun.update({
      where: { id: run.id },
      data: { inputSnapshot: json({ ...(run.inputSnapshot as object), providerKeyPins: pins }) },
    });
    await keys.write(t.context, "gemini", { key: "AIza" + "bR2".repeat(12) });
    const media = bindings();
    const words = await alignFixture(media, t, run);
    using _alignment = fixturePinnedAlignment(words);
    const save = (await media.planning.saved(t.context, run, t.brief))!;
    await t.db.videoRunStep.create({
      data: {
        runId: run.id,
        workspaceId: run.workspaceId,
        key: PLANNING_MANIFEST_KEY,
        idempotencyKey: `${run.id}:fixture-plan`,
        input: {},
        output: json(save),
        state: "SUCCEEDED",
      },
    });
    // Simulate the previous build: estimate first, then reject the already-paid short audio.
    await t.planning.prepare(t.context, await t.store.get(t.context, run.id));
    vi.spyOn(media.renderer, "checkNarrationTiming").mockRejectedValueOnce(
      new LocalAssemblyFailure("NARRATION_TOO_SHORT", "39.4 seconds in a 45-second plan"),
    );
    const speak = vi.spyOn(native.tts, "submit");
    await t.engine.process(job);
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      state: "FAILED",
      pauseReason: "NARRATION_TOO_SHORT",
    });
    await reclaimProviderKeys(t.db, t.context.workspaceId);
    expect(await keys.resolve(t.context, "gemini", pins.gemini)).toBe(originalKey);
    const shots = { runId: run.id, key: { startsWith: "shot-" } };
    const original = await t.db.videoRunStep.findMany({ where: shots, orderBy: { key: "asc" } });
    expect(speak).toHaveBeenCalledOnce();
    await expect(t.control.resume(t.context, run.id)).rejects.toThrow("Run cannot resume");
    await expect(t.control.resume({ ...t.context, role: "EDITOR" }, run.id, true)).rejects.toThrow(
      "owner",
    );
    if (scenario === "started-shot") {
      await t.db.videoRunStep.update({
        where: { id: original[0]!.id },
        data: { startedAt: new Date() },
      });
      await expect(t.control.resume(t.context, run.id, true)).rejects.toThrow("safely reuse");
      expect(await t.store.get(t.context, run.id)).toMatchObject({ state: "FAILED" });
      return;
    }
    if (scenario === "missing-pin" || scenario === "expired-source") {
      if (scenario === "missing-pin") {
        await t.db.providerKeyVersion.delete({
          where: {
            workspaceId_providerId_id: {
              workspaceId: t.context.workspaceId,
              providerId: "gemini",
              id: pins.gemini,
            },
          },
        });
      } else {
        const narration = await t.db.videoRunStep.findFirstOrThrow({
          where: { runId: run.id, key: "media:narration", state: "SUCCEEDED" },
        });
        const output = narration.output as { result: { artifact: { expiresAt: string } } };
        const [clock] = await t.db.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
        output.result.artifact.expiresAt = new Date(clock!.now.getTime() - 60000).toISOString();
        await t.db.videoRunStep.update({
          where: { id: narration.id },
          data: { output: json(output) },
        });
        vi.spyOn(Date, "now").mockReturnValue(clock!.now.getTime() - 120000);
      }
      const before = await t.store.get(t.context, run.id);
      const envelope = await t.db.budgetEnvelope.findFirstOrThrow({ where: { runId: run.id } });
      await expect(t.control.resume(t.context, run.id, true)).rejects.toThrow("safely reuse");
      expect(await t.store.get(t.context, run.id)).toMatchObject({
        state: "FAILED",
        pauseReason: "NARRATION_TOO_SHORT",
        revision: before.revision,
      });
      expect(await t.db.budgetEnvelope.findFirst({ where: { runId: run.id } })).toEqual(envelope);
      expect(speak).toHaveBeenCalledOnce();
      expect(native.submitted).toHaveLength(0);
      return;
    }
    await t.control.resume(t.context, run.id, true);
    const queuedRevision = (await t.store.get(t.context, run.id)).revision;
    await t.control.resume(t.context, run.id, true);
    expect((await t.store.get(t.context, run.id)).revision).toBe(queuedRevision);
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      state: "SHOT_PLANNING",
      pauseReason: null,
    });
    await t.engine.process(job);
    const after = await t.db.videoRunStep.findMany({ where: shots, orderBy: { key: "asc" } });
    expect(after.map((step) => step.id)).toEqual(original.map((step) => step.id));
    expect(await t.store.get(t.context, run.id)).toMatchObject({ state: "GENERATING" });
    expect(speak).toHaveBeenCalledOnce();
    expect(native.submitted).toHaveLength(0);
    expect(await keys.resolve(t.context, "gemini", pins.gemini)).toBe(originalKey);
    await t.control.cancel(t.context, run.id);
    await reclaimProviderKeys(t.db, t.context.workspaceId);
    await expect(keys.resolve(t.context, "gemini", pins.gemini)).rejects.toThrow(
      "saved provider key",
    );
  },
);
