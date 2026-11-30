import { Injectable } from "@nestjs/common";
import {
  AlignedWordSchema,
  AssemblyManifestSchema,
  type AlignedWord,
  type ChannelBrief,
} from "@reelforge/contracts";
import { z } from "zod";
import type { Context, Run } from "../runs/runs.types.js";
import { MediaAssembly } from "../composition/media-assembly.js";
import { MediaJobs } from "../scene-media/media-jobs.js";
import { MediaPlanning } from "../scene-media/media-planning.js";
import { MediaProbe } from "./media-probe.js";
import { captionDriftMs } from "./caption-drift.js";
import type { CriticClip } from "./critic.js";

type Plan = NonNullable<Awaited<ReturnType<MediaPlanning["saved"]>>>;
type Manifest = z.infer<typeof AssemblyManifestSchema>;
@Injectable()
export class CriticEvidence {
  public constructor(
    private readonly assembly: MediaAssembly,
    private readonly jobs: MediaJobs,
    private readonly planning: MediaPlanning,
    private readonly probe: MediaProbe,
  ) {}
  public async load(
    context: Context,
    run: Run,
    brief: ChannelBrief,
  ): Promise<{
    clips: CriticClip[];
    final: Buffer;
    plan: Plan;
    pacingFailure?: string;
  }> {
    const artifacts = await this.assembly.artifacts(context, run);
    const final = artifacts.find(
      (item) => item.kind === "final" && item.contentType === "video/mp4",
    );
    const manifestArtifact = artifacts.find((item) => item.kind === "manifest");
    const alignment = artifacts.find(
      (item) => item.kind === "captions" && item.contentType === "application/json",
    );
    const captions = artifacts.find(
      (item) => item.kind === "captions" && item.contentType === "text/plain",
    );
    const plan = await this.planning.saved(context, run, brief);
    if (!final || !manifestArtifact || !alignment || !plan)
      throw new Error("V5 assembly evidence is incomplete");
    const [finalBytes, manifestBytes, wordsBytes, captionsBytes] = await Promise.all([
      this.jobs.bytes(context, final),
      this.jobs.bytes(context, manifestArtifact),
      this.jobs.bytes(context, alignment),
      captions ? this.jobs.bytes(context, captions) : null,
    ]);
    const manifest = AssemblyManifestSchema.parse(
      JSON.parse(manifestBytes.toString("utf8")) as unknown,
    );
    if (
      manifest.workspaceId !== context.workspaceId ||
      manifest.runId !== run.id ||
      manifest.briefId !== brief.id ||
      manifest.briefVersion !== brief.version ||
      manifest.videoChecksumSha256 !== final.checksumSha256
    )
      throw new Error("Assembly manifest provenance mismatch");
    const words = z
      .array(AlignedWordSchema)
      .min(1)
      .parse(JSON.parse(wordsBytes.toString("utf8")) as unknown);
    if (JSON.stringify(words) !== JSON.stringify(manifest.words))
      throw new Error("Alignment manifest mismatch");
    // V5 burns the captions in and currently persists only word alignment.
    const drift = captionsBytes ? captionDriftMs(words, captionsBytes.toString("utf8")) : null;
    const pacingFailure = narrationPacingFailure(brief.formatKey, manifest.durationSeconds, words);
    return {
      clips: await this.clips(context, manifest, plan, drift),
      final: finalBytes,
      plan,
      ...(pacingFailure && { pacingFailure }),
    };
  }
  private async clips(
    context: Context,
    manifest: Manifest,
    plan: Plan,
    drift: number | null,
  ): Promise<CriticClip[]> {
    return Promise.all(
      plan.manifest.shots.map(async (shot) => {
        const receipt = manifest.receipts.findLast((item) => item.key === `shot-${shot.ordinal}`);
        if (!receipt || receipt.mimeType !== "video/mp4") throw new Error("Shot receipt missing");
        const bytes = await this.jobs.bytes(context, receipt);
        return {
          id: String(shot.ordinal),
          probe: await this.probe.inspect(bytes, drift),
          hookText: plan.script.hook,
          narrativeText: shot.voLine,
          visualDescription: `${shot.keyframePrompt} ${shot.motionPrompt}`,
          captionText: shot.onScreenText,
        };
      }),
    );
  }
}

// A standard explainer aims for 1–2 seconds of outro. Allow up to four seconds
// before rejecting to leave room for natural pauses and alignment uncertainty.
export function narrationPacingFailure(
  format: ChannelBrief["formatKey"],
  duration: number,
  words: readonly AlignedWord[],
): string | undefined {
  if (format !== "explainer") return;
  const end = words.at(-1)?.end;
  if (end !== undefined && duration - end > 4)
    return `Narration ends at ${end.toFixed(1)}s in a ${duration.toFixed(1)}s Short. Shorten the outro or revise the narration before review.`;
}
