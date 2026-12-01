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

it.runIf(process.env.RUN_STANDALONE_RENDER_SMOKE === "1")(
  "renders a 30-second MP4 and JPEG without a DB, queue or provider credentials",
  async () => {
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
        "sine=frequency=440:duration=1",
      ]);
      const music = await upload("music.wav", "audio/wav", [
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=220:duration=30",
      ]);
      // Fixture timings isolate the real FFmpeg and storage path from aeneas.
      const renderer = new MediaRenderer(storage, new SpawnProcessRunner(), {
        alignMeasured: async (): Promise<WordAlignment> => ({ words: [word], highlights: [word] }),
        alignPhrases: async (): Promise<CaptionCue[]> => [word],
      });
      const receipt = await runRenderTask(
        {
          schemaVersion: 1,
          workspaceId,
          runId: "dcc6f193-a20f-4368-95e1-69b191df8df9",
          attemptId: "e7bb94e8-751f-43ed-9de5-5d7fc6b6e12c",
          clips: Array.from({ length: 3 }, () => ({
            receipt: clip,
            seconds: 10,
            transition: "cut",
          })),
          narration: voice,
          music,
          transcript: word.text,
          language: "English",
          pace: 1,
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
      ) as { duration: number; video: { objectKey: string }; cover: { objectKey: string } };
      expect(manifest.duration).toBe(30);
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
