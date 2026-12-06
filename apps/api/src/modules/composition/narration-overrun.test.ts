import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi, type Mock } from "vitest";
import { LocalFilesystemStorageAdapter } from "../asset/storage/local-storage.adapter.js";
import { SpawnProcessRunner } from "./composition.engine.js";
import type { WordAligner, WordAlignment } from "./media-alignment.js";
import { MediaRenderer } from "./media-render.js";
import type { CaptionCue } from "./phrase-captions.js";

const ffmpeg = process.env.FFMPEG_PATH ?? "/usr/bin/ffmpeg";
const localTest = it.runIf(
  existsSync(ffmpeg) && existsSync(process.env.FFPROBE_PATH ?? "/usr/bin/ffprobe"),
);

async function fixture(
  root: string,
  seconds: number,
  pace = 1,
): Promise<{
  renderer: MediaRenderer;
  input: Parameters<MediaRenderer["checkNarrationTiming"]>[0];
  align: Mock<WordAligner["alignMeasured"]>;
  phrases: Mock<WordAligner["alignPhrases"]>;
}> {
  const storage = new LocalFilesystemStorageAdapter(root);
  const workspaceId = randomUUID();
  const { stdout: body } = await promisify(execFile)(
    ffmpeg,
    [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=duration=${seconds}:sample_rate=16000`,
      "-f",
      "wav",
      "pipe:1",
    ],
    { maxBuffer: 4 * 1024 * 1024, encoding: "buffer" },
  );
  const narration = await storage.putObject({
    workspaceId,
    objectKey: "voice.wav",
    body,
    contentType: "audio/wav",
  });
  const align = vi.fn<WordAligner["alignMeasured"]>(
    async (_path, text, _language, _root, duration): Promise<WordAlignment> => {
      const words = [{ text, start: duration - 0.5, end: duration }];
      return { words, highlights: words };
    },
  );
  const phrases = vi.fn<WordAligner["alignPhrases"]>(
    async (_path, text, _language, _root, duration): Promise<CaptionCue[]> => [
      { text, start: duration - 0.5, end: duration },
    ],
  );
  const renderer = new MediaRenderer(storage, new SpawnProcessRunner(), {
    alignMeasured: align,
    alignPhrases: phrases,
  });
  const input = { workspaceId, narration, pace, transcript: "End.", language: "English" };
  return { renderer, input, align, phrases };
}

localTest.each([
  { seconds: 47.47, pace: 1, adjustRequests: false },
  { seconds: 47.47, pace: 1, adjustRequests: true },
  { seconds: 60, pace: 1.25, adjustRequests: true },
])(
  "fits the full $seconds s recording at pace $pace (adjustRequests=$adjustRequests)",
  async ({ seconds, pace, adjustRequests }) => {
    await using root = await mkdtempDisposable(join(tmpdir(), "narration-test-"));
    const { renderer, input, align, phrases } = await fixture(root.path, seconds, pace);
    const fit = await renderer.checkNarrationTiming(input, "explainer", 45, [], adjustRequests);
    if (!fit || !("pace" in fit)) throw new Error("Expected a saved pace correction");
    expect(fit.cutSeconds).toBe(45);
    expect(fit.pace).toBeGreaterThan(pace);
    expect(fit.pace).toBeLessThanOrEqual(pace * 1.12);
    const measured = align.mock.calls[0]![4];
    expect(measured).toBeGreaterThan(44.75);
    expect(measured).toBeLessThanOrEqual(45);
    expect(phrases.mock.calls[0]![4]).toBe(measured);

    // Replaying the saved pace against the original receipt produces the same alignment input.
    await expect(
      renderer.checkNarrationTiming({ ...input, pace: fit.pace }, "explainer", 45),
    ).resolves.toBeUndefined();
    expect(align.mock.calls[1]![4]).toBe(measured);
  },
);

localTest.each([
  { seconds: 51, pace: 1, format: "explainer" },
  { seconds: 95, pace: 2, format: "explainer" },
  { seconds: 47.47, pace: 1, format: "story" },
] as const)("rejects $seconds s at pace $pace for $format", async ({ seconds, pace, format }) => {
  await using root = await mkdtempDisposable(join(tmpdir(), "narration-test-"));
  const { renderer, input, phrases } = await fixture(root.path, seconds, pace);
  await expect(renderer.checkNarrationTiming(input, format, 45)).rejects.toMatchObject({
    code: "NARRATION_TOO_LONG",
  });
  expect(phrases).not.toHaveBeenCalled();
});

localTest("keeps an on-time recording at its pinned pace", async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), "narration-test-"));
  const { renderer, input, align } = await fixture(root.path, 44);
  await expect(renderer.checkNarrationTiming(input, "explainer", 45)).resolves.toBeUndefined();
  expect(align.mock.calls[0]![4]).toBeCloseTo(44, 1);
});

localTest("rejects a corrected recording whose speech ends too early", async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), "narration-test-"));
  const { renderer, input, align, phrases } = await fixture(root.path, 47.47);
  const words = [{ text: input.transcript, start: 39, end: 40 }];
  align.mockResolvedValue({ words, highlights: words });
  phrases.mockRejectedValue(new Error("Unusable phrase timings"));
  await expect(renderer.checkNarrationTiming(input, "explainer", 45)).rejects.toMatchObject({
    code: "NARRATION_TOO_SHORT",
  });
  expect(phrases).not.toHaveBeenCalled();
});

localTest("fits speech to the original 40s after its adjustable shot cut exceeds 45s", async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), "narration-test-"));
  const { renderer, input, align, phrases } = await fixture(root.path, 44);
  const words = [{ text: input.transcript, start: 43.3, end: 43.8 }];
  align.mockResolvedValueOnce({ words, highlights: words });
  const shots = Array.from({ length: 5 }, () => ({
    durationSeconds: 8,
    voLine: input.transcript,
  }));
  const fit = await renderer.checkNarrationTiming(input, "explainer", 40, shots, true);
  expect(fit).toMatchObject({ cutSeconds: 40, pace: expect.closeTo(1.104, 2) });
  expect(align).toHaveBeenCalledTimes(2);
  expect(align.mock.calls[1]![4]).toBeLessThanOrEqual(40);
  expect(phrases).toHaveBeenCalledOnce();
});

localTest.each([
  { seconds: 50.3, pinned: 1, cap: 1.12 },
  { seconds: 89.9, pinned: 1.9, cap: 2 },
])("measures the full recording at the limiting pace of $cap", async ({ seconds, pinned, cap }) => {
  await using root = await mkdtempDisposable(join(tmpdir(), "narration-test-"));
  const { renderer, input, align } = await fixture(root.path, seconds, pinned);
  await expect(renderer.checkNarrationTiming(input, "explainer", 45)).resolves.toEqual({
    cutSeconds: 45,
    pace: cap,
  });
  const measured = align.mock.calls[0]![4];
  expect(measured).toBeGreaterThan(44.85);
  expect(measured).toBeLessThanOrEqual(45);
});
