import { Injectable } from "@nestjs/common";
import { ProviderLimiter } from "@reelforge/ai-providers";
import type { MediaInput, ReferenceResolver } from "@reelforge/ai-providers";
import type { ShotSpec } from "@reelforge/contracts";
import { ProvidersRuntime } from "../openai/providers.runtime.js";
import { AssetService } from "../asset/asset.service.js";
import { ReferenceLibraryService } from "../reference-library/reference-library.service.js";
import { runProviderModels } from "../openai/run-provider-models.js";
import { runProviderKeyPins } from "../openai/provider-key-version.js";
import type { Context, Run, Step } from "../runs/runs.types.js";
import { MediaAccess } from "./media-access.js";
import { MediaJobs } from "./media-jobs.js";
@Injectable()
export class MediaPorts {
  private readonly limiters = new Map<string, ProviderLimiter>();
  public limiter(workspaceId: string, providerId: string): ProviderLimiter {
    const key = `${workspaceId}:${providerId}`;
    let limiter = this.limiters.get(key);
    if (!limiter) {
      limiter = new ProviderLimiter();
      this.limiters.set(key, limiter);
    }
    return limiter;
  }
  public constructor(
    private readonly access: MediaAccess,
    private readonly providers: ProvidersRuntime,
    private readonly jobs: MediaJobs,
  ) {}
  public videoState(workspaceId: string): ReturnType<ProvidersRuntime["videoState"]> {
    return this.providers.videoState(workspaceId);
  }
  public videoOutcome(workspaceId: string): ReturnType<ProvidersRuntime["videoOutcome"]> {
    return this.providers.videoOutcome(workspaceId);
  }
  public async references(
    context: Context,
    shot: Pick<ShotSpec, "references">,
  ): Promise<MediaInput[]> {
    const library = this.access.modules.get(ReferenceLibraryService, { strict: false });
    const assets = this.access.modules.get(AssetService, { strict: false });
    const refs = await library.resolve(context, shot.references);
    return Promise.all(
      refs.map(async (ref): Promise<MediaInput> => {
        if (!ref.assetId || !ref.assetVersion)
          throw new Error("Reference must pin an M04 asset version");
        const asset = await assets.getReference(context, {
          assetId: ref.assetId,
          version: ref.assetVersion,
        });
        if (!asset.mediaType.startsWith("image/") || asset.checksumSha256 !== ref.checksumSha256)
          throw new Error("Pinned reference integrity mismatch");
        const bytes = await this.jobs.bytes(context, asset);
        return { type: "image", mime_type: asset.mediaType, data: bytes.toString("base64") };
      }),
    );
  }
  public forRun(context: Context, run: Run): ReturnType<MediaPorts["get"]> {
    return this.get(context, run);
  }
  public async forAdmittedStep(
    context: Context,
    step: Pick<Step, "runId">,
  ): ReturnType<MediaPorts["get"]> {
    const run = await this.access.runs.store.get(context, step.runId);
    return this.get(context, run, "collection");
  }
  public async get(
    context: Context,
    run: Run,
    videoShot?: ShotSpec | "collection",
  ): Promise<Awaited<ReturnType<ProvidersRuntime["ports"]>>> {
    // Video ports resolve these immediately when they start their HTTP request.
    // Resolve storage and database references before paid dispatch admission.
    const prepared = videoShot &&
      videoShot !== "collection" && {
        key: JSON.stringify(videoShot.references),
        media: await this.references(context, videoShot),
      };
    const references: ReferenceResolver = {
      resolve: async (shot): Promise<MediaInput[]> => {
        if (videoShot === "collection")
          throw new Error("Collection cannot resolve submission inputs");
        if (!prepared) return this.references(context, shot);
        if (JSON.stringify(shot.references) !== prepared.key)
          throw new Error("Video references changed after preparation");
        return prepared.media;
      },
    };
    const ports = await this.providers.ports(
      context,
      references,
      runProviderKeyPins(run.inputSnapshot),
      runProviderModels(run.inputSnapshot),
    );
    if (!videoShot) ports.assertKey("gemini");
    return ports;
  }
}
