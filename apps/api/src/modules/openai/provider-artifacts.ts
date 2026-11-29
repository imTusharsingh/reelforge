import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ArtifactStore, ClipArtifact } from "@reelforge/ai-providers";
import type { StoragePort } from "../asset/storage/storage.port.js";
import { MediaValidationError, type ProcessRunner } from "@reelforge/media";
import { SpawnProcessRunner } from "../composition/composition.engine.js";
import { InvalidProviderMedia, providerInput } from "./provider-audio.js";
const probeSchema = z.object({
  streams: z.array(
    z.object({
      codec_type: z.string(),
      width: z.number().optional(),
      height: z.number().optional(),
      r_frame_rate: z.string().optional(),
    }),
  ),
  format: z.object({ duration: z.string().optional() }),
});
export class ProviderArtifacts implements ArtifactStore {
  public constructor(
    private readonly storage: StoragePort,
    private readonly workspaceId: string,
    private readonly runner: ProcessRunner = new SpawnProcessRunner(),
  ) {}
  public async save(
    input: Uint8Array,
    mimeType: string,
    trimSeconds?: number,
    pcmByteOrder?: "little" | "big",
  ): Promise<Omit<ClipArtifact, "billedSeconds">> {
    try {
      return await this.saveValidated(providerInput(input, mimeType, pcmByteOrder), trimSeconds);
    } catch (error) {
      if (error instanceof MediaValidationError)
        throw new InvalidProviderMedia(
          error.message,
          mimeType.replace(/[^ -~]/g, "").slice(0, 200),
          input.byteLength,
        );
      throw error;
    }
  }
  private async saveValidated(
    { body, mimeType, format }: ReturnType<typeof providerInput>,
    trimSeconds?: number,
  ): Promise<Omit<ClipArtifact, "billedSeconds">> {
    const directory = await mkdtemp(join(tmpdir(), "reelforge-provider-"));
    try {
      const source = join(directory, "source");
      await writeFile(source, body);
      let path = source;
      if (trimSeconds !== undefined || (format && !["mp3", "wav"].includes(format))) {
        if (!format) throw new MediaValidationError("Expected provider audio");
        if (
          trimSeconds !== undefined &&
          (!Number.isFinite(trimSeconds) || trimSeconds <= 0 || trimSeconds > 120)
        )
          throw new Error("Invalid music trim");
        path = join(directory, "trimmed.mp3");
        await this.execute("ffmpeg", [
          "-nostdin",
          "-v",
          "error",
          "-protocol_whitelist",
          "file",
          "-f",
          format,
          "-i",
          source,
          "-t",
          String(trimSeconds ?? 120),
          "-map",
          "0:a:0",
          "-vn",
          "-c:a",
          "libmp3lame",
          path,
        ]);
        body = await readFile(path);
        mimeType = "audio/mpeg";
      }
      const metadata = await this.probe(path, mimeType, path === source ? format : "mp3");
      const checksumSha256 = createHash("sha256").update(body).digest("hex");
      const objectKey = `providers/${checksumSha256}`;
      const stored = await this.storage.putObject({
        workspaceId: this.workspaceId,
        objectKey,
        body,
        contentType: mimeType,
      });
      if (stored.checksumSha256 !== checksumSha256 || stored.byteSize !== body.length)
        throw new Error("Stored provider media integrity mismatch");
      return { objectKey, checksumSha256, byteSize: body.length, mimeType, ...metadata };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  private async execute(
    executable: "ffmpeg" | "ffprobe",
    argv: readonly string[],
  ): Promise<{ stdout: string }> {
    const result = await this.runner.run({ executable, argv, signal: AbortSignal.timeout(30000) });
    if (result.exitCode !== 0) {
      if (
        executable === "ffprobe" ||
        /invalid data|invalid argument|decoding|matches no streams|header missing|end of file|could not find codec parameters/i.test(
          result.stderr,
        )
      )
        throw new MediaValidationError("Provider media process failed");
      throw new Error("Provider media process failed");
    }
    return result;
  }
  private async probe(
    path: string,
    mimeType: string,
    format?: string,
  ): Promise<{ durationSeconds: number; width: number; height: number; fps: number }> {
    const { stdout } = await this.execute("ffprobe", [
      "-v",
      "error",
      ...(format ? ["-protocol_whitelist", "file", "-f", format] : []),
      "-show_streams",
      "-show_format",
      "-of",
      "json",
      path,
    ]);
    let probe: z.infer<typeof probeSchema>;
    try {
      probe = probeSchema.parse(JSON.parse(stdout) as unknown);
    } catch (cause) {
      throw new MediaValidationError("Invalid provider media probe report", { cause });
    }
    const video = probe.streams.find((stream) => stream.codec_type === "video");
    const audio = probe.streams.some((stream) => stream.codec_type === "audio");
    const [numerator, denominator] = (video?.r_frame_rate ?? "0/1").split("/").map(Number);
    const fps = denominator ? numerator! / denominator : 0;
    const durationSeconds = Number(probe.format.duration ?? 0);
    if (
      !Number.isFinite(durationSeconds) ||
      durationSeconds < 0 ||
      !Number.isFinite(fps) ||
      (mimeType.startsWith("video/") && (!video || durationSeconds <= 0)) ||
      (mimeType.startsWith("audio/") && (!audio || durationSeconds <= 0)) ||
      (mimeType.startsWith("image/") && !video)
    )
      throw new MediaValidationError("Invalid probed provider media");
    return { durationSeconds, width: video?.width ?? 0, height: video?.height ?? 0, fps };
  }
}
