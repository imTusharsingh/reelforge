import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { sha256Hex } from "../modules/asset/storage/checksum.js";
import { LocalFilesystemStorageAdapter } from "../modules/asset/storage/local-storage.adapter.js";
import { SpawnProcessRunner } from "../modules/composition/composition.engine.js";
import { MediaRenderer } from "../modules/composition/media-render.js";
import type { WordAlignment } from "../modules/composition/media-alignment.js";
import type { CaptionCue } from "../modules/composition/phrase-captions.js";
import { runRenderTask } from "./render-task.js";

const exec = promisify(execFile);
const workspaceId = "8448b925-3e38-4455-9c33-91ce2302be5c";
const word = { text: "Demo", start: 0.1, end: 0.8 };

it.runIf(process.env.RUN_STANDALONE_RENDER_SMOKE === "1").each([
  { seconds: 30, clipSeconds: [10, 10, 10], audio: 1, spokenEnd: 0.8 },
  { seconds: 42, clipSeconds: [5, 8.5, 8.5, 5, 6.5, 8.5], audio: 40, spokenEnd: 39.4 },
  { seconds: 45, clipSeconds: [6, 8, 8, 7, 8, 8], audio: 47.47, spokenEnd: 44.5 },
])(
  "renders a $seconds-second MP4 and JPEG without a DB, queue or provider credentials",
  async ({ seconds, clipSeconds, audio, spokenEnd }) => {
    const alignedWord = { ...word, start: spokenEnd - 0.7, end: spokenEnd };
    const root = await mkdtemp(join(tmpdir(), "reelfurnace-render-smoke-"));
    try {
      const storage = new LocalFilesystemStorageAdapter(root);
      const upload = async (
        name: string,
        contentType: string,
        args: string[],
      ): Promise<{
        objectKey: string;
        checksumSha256: string;
      }> => {
        const path = join(root, name);
        await exec("ffmpeg", ["-v", "error", "-y", ...args, path]);
        const body = await readFile(path);
        const checksumSha256 = sha256Hex(body);
        const objectKey = `runs/permanent/${checksumSha256}`;
        await storage.putObject({ workspaceId, objectKey, body, contentType });
        return { objectKey, checksumSha256 };
      };

      const clip = await upload("clip.mp4", "video/mp4", [
        "-f",
        "lavfi",
        "-i",
        "color=c=0x142A44:s=720x1280:r=24:d=10",
        "-an",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
      ]);
      const voice = await upload("voice.wav", "audio/wav", [
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=440:duration=${audio}`,
      ]);
      const music = await upload("music.wav", "audio/wav", [
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=220:duration=${seconds}`,
      ]);
      // Fixture timings isolate the real FFmpeg and storage path from aeneas.
      const renderer = new MediaRenderer(storage, new SpawnProcessRunner(), {
        alignMeasured: async (_path, _text, _language, _root, duration): Promise<WordAlignment> => {
          expect(duration).toBeGreaterThanOrEqual(spokenEnd);
          expect(duration).toBeLessThanOrEqual(seconds);
          return { words: [alignedWord], highlights: [alignedWord] };
        },
        alignPhrases: async (): Promise<CaptionCue[]> => [alignedWord],
      });
      const narration = {
        workspaceId,
        narration: voice,
        transcript: word.text,
        language: "English",
        pace: 1,
      };
      if (audio > seconds) {
        const fit = await renderer.checkNarrationTiming(narration, "explainer", seconds);
        if (!fit || !("pace" in fit)) throw new Error("Expected a fitted narration pace");
        narration.pace = fit.pace;
      }
      const receipt = await runRenderTask(
        {
          schemaVersion: 1,
          ...narration,
          runId: "dcc6f193-a20f-4368-95e1-69b191df8df9",
          attemptId: "e7bb94e8-751f-43ed-9de5-5d7fc6b6e12c",
          clips: clipSeconds.map((length) => ({
            receipt: clip,
            seconds: length,
            transition: "cut",
          })),
          music,
        },
        renderer,
        storage,
      );
      const manifest = JSON.parse(
        (
          await storage.getObject({
            workspaceId,
            objectKey: receipt.objectKey,
          })
        ).toString(),
      ) as {
        duration: number;
        words: unknown[];
        video: { objectKey: string };
        cover: { objectKey: string };
      };
      expect(manifest.duration).toBe(seconds);
      expect(manifest.words).toEqual([alignedWord]);
      const video = await storage.getObject({ workspaceId, objectKey: manifest.video.objectKey });
      const cover = await storage.getObject({ workspaceId, objectKey: manifest.cover.objectKey });
      expect(video.subarray(4, 8).toString("ascii")).toBe("ftyp");
      expect(cover.subarray(0, 2)).toEqual(Buffer.from([255, 216]));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  90_000,
);
