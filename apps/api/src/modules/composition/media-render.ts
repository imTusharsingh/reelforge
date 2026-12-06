import { narrationPacingFailure, explainerCut, maximumCorrectionPace } from "./narration-timing.js";
import type { NarrationFit } from "./fitted-narration.js";
import { fittingShotFrames } from "./shot-narration-plan.js";
import { LocalAssemblyFailure } from "./local-assembly-failure.js";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Inject, Injectable } from "@nestjs/common";
import {
  NarratorPaceSchema,
  type AlignedWord,
  type ChannelBrief,
  type MediaReceipt,
} from "@reelforge/contracts";
import { STORAGE_PORT, type StoragePort } from "../asset/storage/storage.port.js";
import { SpawnProcessRunner } from "./composition.engine.js";
import { LocalWordAligner, type WordAligner, type WordAlignment } from "./media-alignment.js";
import { highlightedCaptions } from "./highlighted-captions.js";
import type { CaptionCue } from "./phrase-captions.js";
import { assemblyArguments, type AssemblyClip } from "./media-filter.js";

const narrationToleranceSeconds = 0.15;

type NarrationInput = Pick<
  RenderMediaInput,
  "workspaceId" | "narration" | "transcript" | "language" | "pace"
>;

type RenderAsset = Pick<MediaReceipt, "objectKey" | "checksumSha256">;

type RenderMediaInput<TAsset extends RenderAsset = RenderAsset> = {
  workspaceId: string;
  clips: { receipt: TAsset; seconds: number; transition: string }[];
  narration: TAsset;
  music: TAsset;
  transcript: string;
  language: string;
  pace: number;
};
type RenderedMedia = {
  video: Buffer;
  cover: Buffer;
  words: AlignedWord[];
  highlights: (AlignedWord | null)[];
  cues: CaptionCue[];
  duration: number;
};

@Injectable()
export class MediaRenderer {
  public constructor(
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    private readonly runner: SpawnProcessRunner,
    @Inject(LocalWordAligner) private readonly aligner: WordAligner,
  ) {}
  public render(input: RenderMediaInput<MediaReceipt>): Promise<RenderedMedia> {
    return this.renderFromAssets(input);
  }

  public async renderFromAssets(input: RenderMediaInput): Promise<RenderedMedia> {
    const root = await mkdtemp(join(tmpdir(), "reelforge-v5-"));
    try {
      const seconds = input.clips.reduce((sum, clip) => sum + clip.seconds, 0);
      if (seconds < 30 || seconds > 45)
        throw new LocalAssemblyFailure("RENDER_DURATION_UNSUPPORTED", "Unsupported video duration");
      const clips = await this.prepareClips(input, root);
      const narration = await this.prepareNarration(input, root);
      const music = join(root, "music");
      await this.materialize(input.workspaceId, input.music, music);
      // The mix pads voice to the video duration later. Align only the paced speech:
      // trailing mix silence can collapse the last several words onto the final frame.
      const { words, highlights, cues } = await this.timings(
        narration,
        input,
        root,
        seconds,
        await this.narrationDuration(narration),
      );
      const captions = join(root, "captions.ass"),
        output = join(root, "final.mp4"),
        cover = join(root, "cover.jpg");
      await writeFile(captions, highlightedCaptions(cues, words, highlights));
      await this.call(
        "ffmpeg",
        assemblyArguments(clips, narration, music, captions, output, seconds),
      );
      await this.verify(output, seconds);
      await this.cover(output, cover);
      const bytes = await readFile(output),
        coverBytes = await readFile(cover);
      if (!bytes.length || !coverBytes.subarray(0, 2).equals(Buffer.from([255, 216])))
        throw new Error("Assembly outputs missing or invalid");
      return { video: bytes, cover: coverBytes, words, highlights, cues, duration: seconds };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  public async checkNarrationTiming(
    input: NarrationInput,
    format: ChannelBrief["formatKey"],
    seconds: number,
    shots: readonly { durationSeconds: number; voLine: string }[] = [],
    adjustRequests = false,
  ): Promise<NarrationFit | void> {
    const root = await mkdtemp(join(tmpdir(), "reelforge-narration-"));
    try {
      // No trim here: measuring the capped render would hide speech that doesn't fit.
      const path = await this.prepareNarration(input, root);
      const duration = await this.narrationDuration(path);
      const maximumAudioDuration = adjustRequests
        ? Math.min(45 + narrationToleranceSeconds, seconds + 5)
        : seconds + narrationToleranceSeconds;
      if (format === "explainer" && duration > maximumAudioDuration)
        return await this.fitOverrun(input, root, duration, seconds);
      const { words, highlights } = await this.aligner.alignMeasured(
        path,
        input.transcript,
        input.language,
        root,
        duration,
      );
      const end = words.at(-1)?.end ?? 0;
      const mismatch = narrationPacingFailure(format, seconds, words);
      const durationFits =
        duration <= seconds + (format === "explainer" ? narrationToleranceSeconds : 0);
      const legacyFits = durationFits && end <= seconds && !mismatch;
      if (format === "explainer" && end > 0 && shots.length && highlights.every(Boolean)) {
        const cut = explainerCut(seconds, duration, end);
        if (cut !== undefined && (adjustRequests || cut < seconds)) {
          const clipFrames = fittingShotFrames(shots, words, cut, adjustRequests);
          if (clipFrames) {
            const phrases = await this.aligner.alignPhrases(
              path,
              input.transcript,
              input.language,
              root,
              duration,
              highlights,
            );
            highlightedCaptions(phrases, words, highlights);
            return { cutSeconds: cut, clipFrames };
          }
        }
      }
      if (legacyFits) return;
      if (format === "explainer" && (!durationFits || end > seconds))
        return await this.fitOverrun(input, root, duration, seconds);
      if (format !== "explainer" && !mismatch && (await this.silentTail(path, seconds))) return;
      if (!mismatch || duration > seconds + narrationToleranceSeconds || end > seconds)
        throw narrationTooLong(duration, seconds);
      throw new LocalAssemblyFailure("NARRATION_TOO_SHORT", mismatch!);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  private async fitOverrun(
    input: NarrationInput,
    root: string,
    duration: number,
    seconds: number,
  ): Promise<NarrationFit> {
    // Leave room for atempo's window rounding and measure the actual result before buying clips.
    const pace = Math.min(
      input.pace * (duration / (seconds - narrationToleranceSeconds)),
      maximumCorrectionPace(input.pace),
    );
    if (pace <= input.pace) throw narrationTooLong(duration, seconds);
    const path = await this.applyPace(root, pace);
    const measured = await this.narrationDuration(path);
    if (measured > seconds) throw narrationTooLong(measured, seconds);
    const { words, highlights, cues } = await this.timings(
      path,
      input,
      root,
      seconds,
      measured,
      true,
    );
    highlightedCaptions(cues, words, highlights);
    return { cutSeconds: seconds, pace };
  }

  /** A measured word end alone does not prove that the discarded source is silent. */
  private async silentTail(path: string, cut: number): Promise<boolean> {
    const report = await this.call(
      "ffmpeg",
      ["-nostdin", "-ss", String(cut), "-i", path, "-af", "volumedetect", "-f", "null", "-"],
      "stderr",
    );
    const peak = /max_volume: (-?\d+(?:\.\d+)?) dB/u.exec(report)?.[1];
    return peak !== undefined && Number(peak) <= -50;
  }

  private async prepareNarration(input: NarrationInput, root: string): Promise<string> {
    if (!NarratorPaceSchema.safeParse(input.pace).success)
      throw new LocalAssemblyFailure("NARRATION_PACE_UNSUPPORTED", "Unsupported narration pace");
    await this.materialize(input.workspaceId, input.narration, join(root, "raw-voice"));
    return this.applyPace(root, input.pace);
  }

  private async applyPace(root: string, pace: number): Promise<string> {
    const paced = join(root, "narration.wav");
    await this.call("ffmpeg", [
      "-nostdin",
      "-y",
      "-i",
      join(root, "raw-voice"),
      "-af",
      `atempo=${pace}`,
      "-ar",
      "16000",
      "-ac",
      "1",
      paced,
    ]);
    return paced;
  }

  private async timings(
    path: string,
    input: NarrationInput,
    root: string,
    maximum: number,
    duration: number,
    checkExplainerOutro = false,
  ): Promise<{ cues: CaptionCue[] } & WordAlignment> {
    const aligned = await this.aligner.alignMeasured(
      path,
      input.transcript,
      input.language,
      root,
      duration,
    );
    if ((aligned.words.at(-1)?.end ?? Infinity) > maximum)
      throw new LocalAssemblyFailure(
        "NARRATION_TOO_LONG",
        "The final spoken word exceeds the delivered cut.",
      );
    if (checkExplainerOutro) {
      const mismatch = narrationPacingFailure("explainer", maximum, aligned.words);
      if (mismatch) throw new LocalAssemblyFailure("NARRATION_TOO_SHORT", mismatch);
    }
    const cues = await this.aligner.alignPhrases(
      path,
      input.transcript,
      input.language,
      root,
      duration,
      aligned.highlights,
    );
    return { ...aligned, cues };
  }
  private async narrationDuration(path: string): Promise<number> {
    const audio = (await this.inspect(path)).find((stream) => stream.codec_type === "audio");
    const duration = Number(audio?.duration);
    if (!Number.isFinite(duration) || duration <= 0)
      throw new Error("Could not measure narration duration");
    return duration;
  }
  private async cover(output: string, cover: string): Promise<void> {
    await this.call("ffmpeg", [
      "-nostdin",
      "-y",
      "-ss",
      "1",
      "-i",
      output,
      "-frames:v",
      "1",
      "-update",
      "1",
      cover,
    ]);
  }
  private async prepareClips(input: RenderMediaInput, root: string): Promise<AssemblyClip[]> {
    const clips: AssemblyClip[] = [];
    for (const [index, clip] of input.clips.entries()) {
      const path = join(root, `clip-${index}.mp4`);
      await this.materialize(input.workspaceId, clip.receipt, path);
      const probe = await this.inspect(path);
      const video = probe.find((stream) => stream.codec_type === "video");
      if (
        !video ||
        Number(video.width) !== 720 ||
        Number(video.height) !== 1280 ||
        Number(video.duration) + 0.05 < clip.seconds
      )
        throw new Error("Expected a real 720p 9:16 clip covering the shot");
      clips.push({
        path,
        seconds: clip.seconds,
        fade: /fade|crossfade/i.test(clip.transition),
      });
    }
    return clips;
  }
  private async materialize(
    workspaceId: string,
    receipt: RenderAsset,
    path: string,
  ): Promise<void> {
    const bytes = await this.storage.getObject({ workspaceId, objectKey: receipt.objectKey });
    if (createHash("sha256").update(bytes).digest("hex") !== receipt.checksumSha256)
      throw new Error("Pinned media checksum mismatch");
    await writeFile(path, bytes);
  }
  private async call(
    executable: "ffmpeg" | "ffprobe",
    argv: string[],
    output: "stdout" | "stderr" = "stdout",
  ): Promise<string> {
    const result = await this.runner.run({ executable, argv, signal: AbortSignal.timeout(300000) });
    if (
      result.exitCode &&
      /Unknown encoder|Encoder .*not found|No such filter|Muxer .*not found/iu.test(result.stderr)
    )
      throw new LocalAssemblyFailure(
        "MEDIA_CODEC_UNAVAILABLE",
        "Install FFmpeg with the required encoder, MP4 muxer and subtitle support.",
      );
    if (result.exitCode)
      throw new Error("Local media process failed", {
        cause: new Error(result.stderr.slice(-3000)),
      });
    return result[output];
  }
  private async inspect(path: string): Promise<Record<string, unknown>[]> {
    const result: unknown = JSON.parse(
      await this.call("ffprobe", ["-v", "error", "-show_streams", "-of", "json", path]),
    );
    if (
      typeof result !== "object" ||
      result === null ||
      !("streams" in result) ||
      !Array.isArray(result.streams)
    )
      throw new Error("Invalid media inspection");
    return result.streams as Record<string, unknown>[];
  }
  private async verify(path: string, seconds: number): Promise<void> {
    const streams = await this.inspect(path),
      video = streams.find((s) => s.codec_type === "video"),
      audio = streams.find((s) => s.codec_type === "audio");
    if (
      !video ||
      !audio ||
      video.width !== 1080 ||
      video.height !== 1920 ||
      video.codec_name !== "h264" ||
      audio.codec_name !== "aac" ||
      !["24/1", "24"].includes(String(video.r_frame_rate)) ||
      Math.abs(Number(video.duration) - seconds) > 0.15
    )
      throw new Error("Assembly failed the locked technical profile", {
        cause: new Error(JSON.stringify({ video, audio })),
      });
  }
}

function narrationTooLong(duration: number, seconds: number): LocalAssemblyFailure {
  return new LocalAssemblyFailure(
    "NARRATION_TOO_LONG",
    `Paced narration runs ${duration.toFixed(2)}s in a ${seconds.toFixed(2)}s Short.`,
  );
}
