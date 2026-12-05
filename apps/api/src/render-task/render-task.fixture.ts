import { vi, type Mock } from "vitest";
import type { MediaRenderer } from "../modules/composition/media-render.js";

export const workspaceId = "8448b925-3e38-4455-9c33-91ce2302be5c";
export const runId = "dcc6f193-a20f-4368-95e1-69b191df8df9";
export const attemptId = "e7bb94e8-751f-43ed-9de5-5d7fc6b6e12c";
export const checksum = "a".repeat(64);
export const asset = { objectKey: `runs/permanent/${checksum}`, checksumSha256: checksum };
export const manifest = {
  schemaVersion: 1,
  workspaceId,
  runId,
  attemptId,
  clips: [{ receipt: asset, seconds: 30, transition: "cut" }],
  narration: asset,
  music: asset,
  transcript: "Demo",
  language: "English",
  pace: 1,
};

export function rendererFixture(): { renderFromAssets: Mock<MediaRenderer["renderFromAssets"]> } {
  return {
    renderFromAssets: vi.fn(async () => ({
      video: Buffer.from("video fixture"),
      cover: Buffer.from("cover fixture"),
      words: [{ text: "Demo", start: 0, end: 1 }],
      highlights: [null],
      cues: [{ text: "Demo", start: 0, end: 1 }],
      duration: 30,
    })),
  };
}
