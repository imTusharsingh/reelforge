export type ProviderKind = "llm" | "image" | "video" | "tts";
export type CostModel = Readonly<{
  currency: string;
  unit: "request" | "second" | "token" | "megapixel" | "character";
  amount: number | null;
}>;
export type CapabilityMetadata = Readonly<{
  providerId: string;
  capabilityId: string;
  kind: ProviderKind;
  input: ReadonlyArray<string>;
  output: ReadonlyArray<string>;
  supportsReferenceImages: boolean;
  durationSeconds?: Readonly<{ min: number; max: number }>;
  resolution?: Readonly<{ maxWidth: number; maxHeight: number }>;
  asynchronous: boolean;
  polling: boolean;
  regions: ReadonlyArray<string>;
  costModel: CostModel;
}>;
export type ProviderUsage = Readonly<{
  inputTokens?: number;
  outputTokens?: number;
  seconds?: number;
  characters?: number;
}>;
export type ProviderProvenance = Readonly<{
  modelVersion: string;
  promptVersion: string;
  cost: number | null;
  currency?: string;
  usage?: ProviderUsage;
}>;
export type LlmRequest = Readonly<{
  prompt: string;
  systemPrompt?: string;
  model?: string;
  correlationId: string;
}>;
export type LlmResponse<T = unknown> = Readonly<{
  output: T;
  metadata: ProviderProvenance;
  providerRequestId?: string;
}>;
export interface LlmProviderPort<T = unknown> {
  readonly capability: CapabilityMetadata;
  complete(request: LlmRequest): Promise<LlmResponse<T>>;
}
export type QualityReviewCriterion =
  | "FACTUALITY"
  | "CLARITY"
  | "COHERENCE"
  | "ENGAGEMENT"
  | "GENRE_FIT";
export type QualityReviewCriterionResult = Readonly<{
  score: number;
  evidence: ReadonlyArray<string>;
  limitations: ReadonlyArray<string>;
}>;
export type ImageRequest = Readonly<{
  prompt: string;
  referenceImageIds?: ReadonlyArray<string>;
  correlationId: string;
}>;
export type ImageResponse = Readonly<{
  mediaId: string;
  metadata: ProviderProvenance;
  providerRequestId?: string;
}>;
export type ProviderMediaPayload = Readonly<{
  declaredMediaType: string;
  body: Uint8Array;
}>;
export type MediaGenerationResponse = ImageResponse &
  Readonly<{
    providerJobId?: string;
    media: ProviderMediaPayload;
  }>;
export interface ImageProviderPort {
  readonly capability: CapabilityMetadata;
  generate(request: ImageRequest): Promise<MediaGenerationResponse>;
}
export type VideoRequest = Readonly<{
  prompt: string;
  durationSeconds: number;
  correlationId: string;
  providerJobId?: string;
  /** Reuses the first submit's idempotency key when that submit's result is uncertain. */
  idempotencyKey?: string;
  /** Called once the provider has accepted a job and before polling starts. */
  onProviderJobAccepted?: (providerJobId: string) => Promise<void>;
}>;
export interface VideoProviderPort {
  readonly capability: CapabilityMetadata;
  generate(request: VideoRequest): Promise<MediaGenerationResponse>;
}
export type TtsRequest = Readonly<{
  text: string;
  voice: string;
  correlationId: string;
}>;
export interface TtsProviderPort {
  readonly capability: CapabilityMetadata;
  synthesize(request: TtsRequest): Promise<MediaGenerationResponse>;
}
export type ProviderErrorCode =
  | "NOT_CONFIGURED"
  | "INVALID_KEY"
  | "CAPABILITY_NOT_REGISTERED"
  | "INVALID_REQUEST"
  | "BUDGET_EXCEEDED"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_REJECTED"
  | "UNKNOWN";
export type ProviderErrorDetails = Readonly<{
  /** False only when this process provably did not send the provider request. */
  providerCalled?: boolean;
  providerJobId?: string;
}>;

export class ProviderError extends Error {
  public readonly providerCalled: boolean;
  public readonly providerJobId: string | undefined;

  public constructor(
    public readonly code: ProviderErrorCode,
    message: string,
    public readonly correlationId: string,
    details: ProviderErrorDetails = {},
  ) {
    super(message);
    this.name = "ProviderError";
    this.providerCalled = details.providerCalled !== false;
    this.providerJobId = details.providerJobId;
  }
}
export type UsageLedgerEntry = Readonly<{
  providerId: string;
  capabilityId: string;
  correlationId: string;
  requestedAt: Date;
  completedAt: Date;
  latencyMs: number;
  usage: ProviderUsage | null;
  estimatedCost: number | null;
  actualCost: number | null;
  currency: string | null;
  responseMetadata: Readonly<Record<string, string | number | boolean | null>>;
}>;
export interface UsageLedger {
  record(entry: UsageLedgerEntry): Promise<void>;
}
export * from "./v2/ports.js";
export * from "./v2/money.js";
export * from "./v2/http.js";
export * from "./v2/config.js";
export * from "./v2/catalog.js";
export * from "./v2/interactions.js";
export * from "./v2/video.js";
export * from "./v2/media.js";
export * from "./v2/text.js";
export * from "./v2/router.js";
export * from "./v2/limiter.js";
