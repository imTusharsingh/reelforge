import { createHash } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  capabilityCatalog,
  defaultProviderModels,
  type ProviderModels,
  ProviderHttp,
  Interactions,
  OmniVideo,
  GrokVideo,
  NanoBanana,
  GeminiText,
  GeminiTts,
  LyriaMusic,
  ProviderLimiter,
  VideoRouter,
  type FailedJobStatus,
  type ReferenceResolver,
  type Money,
  type VideoGenPort,
  type VideoRoutingState,
  type RecordVideoOutcome,
  type RoutedJob,
} from "@reelforge/ai-providers";
import type { ShotSpec } from "@reelforge/contracts";
import type { WorkspaceContext } from "../identity/identity.types.js";
import { STORAGE_PORT, type StoragePort } from "../asset/storage/storage.port.js";
import { ProviderArtifacts } from "./provider-artifacts.js";
import { ProviderKeyUnavailable, ProviderKeys, type Vendor } from "./provider-keys.js";
import { ProviderVideoHealth } from "./provider-video-health.js";
import type { ProviderKeyPins } from "./provider-key-version.js";
import { WorkspaceModels } from "./workspace-models.js";
import { ProviderLedger } from "./provider-ledger.js";

@Injectable()
export class ProvidersRuntime {
  public videoState(workspaceId: string): Promise<VideoRoutingState> {
    return this.health.state(workspaceId);
  }

  public videoOutcome(workspaceId: string): RecordVideoOutcome {
    return (providerId, outcome): Promise<void> =>
      this.health.record(workspaceId, providerId, outcome);
  }

  private readonly limiters = new Map<string, ProviderLimiter>();
  public constructor(
    private readonly keys: ProviderKeys,
    private readonly ledger: ProviderLedger,
    private readonly health: ProviderVideoHealth,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    @Optional() private readonly workspaceModels?: WorkspaceModels,
  ) {}
  public modelSelection(context: WorkspaceContext): Promise<ProviderModels> {
    return this.workspaceModels?.resolve(context) ?? Promise.resolve(defaultProviderModels);
  }
  public async ports(
    context: WorkspaceContext,
    references: ReferenceResolver,
    pins?: ProviderKeyPins,
    pinnedModels?: ProviderModels,
  ): Promise<{
    assertKey: (vendor: Vendor) => void;
    omni: OmniVideo;
    grok: GrokVideo;
    image: NanoBanana;
    text: GeminiText;
    textModel: string;
    tts: GeminiTts;
    music: LyriaMusic;
  }> {
    const models = pinnedModels ?? (await this.modelSelection(context));
    const [gemini, xai] = await Promise.all([
      this.readCredential(context, "gemini", pins?.gemini),
      this.readCredential(context, "xai", pins?.xai),
    ]);
    const catalog = capabilityCatalog(context.workspaceId, models, {
      gemini: !!gemini,
      xai: !!xai,
    });
    const store = new ProviderArtifacts(this.storage, context.workspaceId);
    const http = {
      gemini: new ProviderHttp(gemini ?? "", "gemini"),
      xai: new ProviderHttp(xai ?? "", "xai"),
    };
    const client = new Interactions(http.gemini, store);
    return {
      assertKey: (vendor): void => http[vendor].assertKey(),
      omni: new OmniVideo(client, catalog[0]!, references),
      grok: new GrokVideo(http.xai, store, catalog[5]!, references),
      image: new NanoBanana(client, models.image),
      text: new GeminiText(client, models.text),
      textModel: models.text,
      tts: new GeminiTts(client, models.tts),
      music: new LyriaMusic(client, models.music),
    };
  }
  private async readCredential(
    context: WorkspaceContext,
    vendor: Vendor,
    version?: string | null,
  ): Promise<string | undefined> {
    try {
      return await this.keys.resolve(context, vendor, version);
    } catch (error) {
      // Only this provider's port fails closed. Never replace a missing or unreadable pin.
      if (error instanceof ProviderKeyUnavailable) return undefined;
      throw error;
    }
  }
  public async router(
    context: WorkspaceContext,
    channelId: string | null,
    references: ReferenceResolver,
    rewrite: (spec: ShotSpec) => Promise<ShotSpec>,
    allowFallback: (providerId: string, estimate: Money) => Promise<void>,
  ): Promise<VideoRouter> {
    const ports = await this.ports(context, references);
    return new VideoRouter(
      [
        { port: ports.omni, tier: 0 },
        { port: ports.grok, tier: 1 },
      ],
      {
        assertReplaySafe: async (spec, key): Promise<void> => {
          assertWorkspace(context.workspaceId, spec);
          await this.ledger.assertReplaySafe(context.workspaceId, correlations(key));
        },
        recordBilling: (job, port, seconds, failure): Promise<void> =>
          this.recordRoutedBill(context.workspaceId, job, port, seconds, failure),
        confirmRefusal: (job: RoutedJob): Promise<void> =>
          this.confirmRefusedJob(context.workspaceId, job),
        submitRouted: async (
          port,
          spec,
          key,
          logicalKey,
          fallback,
          replaces,
        ): Promise<{ providerJobId: string }> => {
          assertWorkspace(context.workspaceId, spec);
          ports.assertKey(port === ports.omni ? "gemini" : "xai");
          return this.limiter(port).run(
            port.estimate(spec),
            () =>
              this.ledger.submit(port, spec, correlation(key), channelId, key, {
                lock: `${context.workspaceId}:${logicalKey}`,
                correlations: correlations(logicalKey),
                ...(replaces ? { replaces: correlation(replaces) } : {}),
                ...(fallback
                  ? {
                      authorize: () =>
                        allowFallback(port.capabilities().providerId, port.estimate(spec)),
                    }
                  : {}),
              }),
            port.capabilities().providerId === "gemini",
          );
        },
        allowFallback,
      },
      rewrite,
      Date.now,
      await this.videoState(context.workspaceId),
      this.videoOutcome(context.workspaceId),
    );
  }
  public async reconcile(
    workspaceId: string,
    key: string,
    port: VideoGenPort,
    providerJobId: string,
  ): Promise<void> {
    const artifact = await port.fetch(providerJobId, (seconds, failure) =>
      this.recordVideoBill(workspaceId, key, port, providerJobId, seconds, failure),
    );
    await this.ledger.finish(workspaceId, correlation(key), port, artifact, providerJobId);
  }
  private confirmRefusedJob(workspaceId: string, job: RoutedJob): Promise<void> {
    return this.ledger.confirmRefusal(workspaceId, correlation(job.idemKey), job.providerJobId);
  }
  private recordRoutedBill(
    workspaceId: string,
    job: RoutedJob,
    port: VideoGenPort,
    seconds: number,
    failure?: FailedJobStatus,
  ): Promise<void> {
    return this.recordVideoBill(
      workspaceId,
      job.idemKey,
      port,
      job.providerJobId,
      seconds,
      failure,
    );
  }
  private recordVideoBill(
    workspaceId: string,
    key: string,
    port: VideoGenPort,
    providerJobId: string,
    billedSeconds: number,
    failure?: FailedJobStatus,
  ): Promise<void> {
    return this.ledger.finish(
      workspaceId,
      correlation(key),
      port,
      { billedSeconds },
      providerJobId,
      failure,
    );
  }
  private limiter(port: VideoGenPort): ProviderLimiter {
    const id = port.capabilities().providerId;
    let limiter = this.limiters.get(id);
    if (!limiter) {
      limiter = new ProviderLimiter();
      this.limiters.set(id, limiter);
    }
    return limiter;
  }
}
function correlation(key: string): string {
  const hash = createHash("sha256").update(key).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function correlations(key: string): string[] {
  return ["gemini", "xai"].flatMap((id) => [
    correlation(`${key}:${id}`),
    correlation(`${key}:${id}:rewrite`),
  ]);
}

function assertWorkspace(workspaceId: string, spec: ShotSpec): void {
  if (spec.workspaceId !== workspaceId)
    throw new Error("Cross-workspace provider dispatch rejected");
}
