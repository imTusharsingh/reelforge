import {
  EmptyMediaResponse,
  ProviderFailure,
  SubmissionRefused,
  TerminalMediaJob,
  ProviderHttp,
  record,
  requiredString,
  type Json,
} from "./http.js";
import type {
  ArtifactStore,
  ClipArtifact,
  JobStatus,
  MediaDeliveryFailure,
  RecordBilledSeconds,
} from "./ports.js";

export type ProviderMediaDetails = { mimeType: string | null; byteSize: number | null };

export class InvalidAudioPayload extends ProviderFailure {
  public constructor(public readonly media: ProviderMediaDetails) {
    super("INVALID", true);
    this.message = "Invalid completed provider audio payload";
  }
}

/** REST Interactions boundary. Callers persist the returned id before scheduling polls. */
export class Interactions {
  public constructor(
    private readonly http: ProviderHttp,
    private readonly store: ArtifactStore,
  ) {}

  public result(
    body: Json,
    key: string,
    onBodySent?: () => Promise<void>,
    timeoutMs?: number,
  ): Promise<Json> {
    const request = { ...body, background: false, store: false };
    return onBodySent
      ? this.http.paidJson("interactions", request, key, onBodySent, timeoutMs)
      : this.http.json("interactions", request, key);
  }

  public async submitPaidText(
    body: Json,
    dispatchKey: string,
    onBodySent: () => Promise<void>,
  ): Promise<string> {
    const response = await this.http.paidJson(
      "interactions",
      { ...body, background: true, store: true },
      dispatchKey,
      onBodySent,
    );
    return requiredString(response.id);
  }

  public async submit(body: Json, idemKey: string): Promise<{ providerJobId: string }> {
    if (!idemKey.trim()) throw new ProviderFailure("INVALID", false);
    const response = await this.http.json(
      "interactions",
      { ...body, background: true, store: true },
      idemKey,
    );
    if (this.status(response) === "refused")
      throw new SubmissionRefused(
        typeof response.id === "string" && response.id.trim() ? response.id : null,
        this.billedSeconds(response),
      );
    return { providerJobId: requiredString(response.id) };
  }

  public async poll(id: string, recordBilling?: RecordBilledSeconds): Promise<JobStatus> {
    const response = await this.get(id);
    const status = this.status(response);
    await this.recordTerminalBilling(response, status, recordBilling);
    return status;
  }

  public async fetch(
    id: string,
    kind: "video" | "image" | "audio",
    trimSeconds?: number,
    recordBilling?: RecordBilledSeconds,
    onMediaFailure?: MediaDeliveryFailure,
  ): Promise<ClipArtifact> {
    const response = await this.get(id);
    const status = this.status(response);
    const billedSeconds = await this.recordTerminalBilling(response, status, recordBilling);
    if (status === "refused" || status === "failed") throw new TerminalMediaJob(status);
    if (status !== "succeeded") throw new ProviderFailure("INVALID", true);
    const artifact = await this.download(response, kind, trimSeconds).catch(onMediaFailure);
    return { ...artifact, billedSeconds };
  }

  private async download(
    response: Json,
    kind: "video" | "image" | "audio",
    trimSeconds?: number,
  ): ReturnType<ArtifactStore["save"]> {
    let declared: unknown;
    let bytes: Uint8Array | undefined;
    let mimeType: string;
    try {
      const content = this.outputs(response).findLast((item) => item.type === kind);
      if (!content) throw new ProviderFailure("INVALID", true);
      declared = content.mime_type;
      bytes =
        typeof content.uri === "string"
          ? await this.http.bytes(content.uri)
          : kind === "audio" && content.data === ""
            ? new Uint8Array()
            : this.decode(requiredString(content.data));
      mimeType = requiredString(declared);
    } catch (error) {
      const invalidContent =
        error instanceof ProviderFailure && error.kind === "INVALID" && !error.http;
      const invalidUri =
        error instanceof TypeError && "code" in error && error.code === "ERR_INVALID_URL";
      if (kind !== "audio" || !(invalidContent || invalidUri)) throw error;
      throw new InvalidAudioPayload({
        mimeType:
          typeof declared === "string" ? declared.replace(/[^ -~]/g, "").slice(0, 200) : null,
        byteSize: error instanceof EmptyMediaResponse ? 0 : (bytes?.byteLength ?? null),
      });
    }
    // Gemini raw PCM is little-endian even when the Interactions MIME is audio/L16.
    return kind === "audio"
      ? this.store.save(bytes, mimeType, trimSeconds, "little")
      : this.store.save(bytes, mimeType, trimSeconds);
  }
  private async recordTerminalBilling(
    response: Json,
    status: JobStatus,
    recordBilling?: RecordBilledSeconds,
  ): Promise<number | null> {
    if (status === "running" || status === "queued") return null;
    const seconds = this.billedSeconds(response);
    if (seconds === null) return null;
    if (status === "succeeded") await recordBilling?.(seconds);
    else await recordBilling?.(seconds, status);
    return seconds;
  }

  private billedSeconds(response: Json): number | null {
    const usage = response.usage;
    if (!usage || typeof usage !== "object" || !("billed_seconds" in usage)) return null;
    const seconds = usage.billed_seconds;
    return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  }

  public async get(id: string): Promise<Json> {
    if (!id.trim()) throw new ProviderFailure("INVALID", false);
    return this.http.json(`interactions/${encodeURIComponent(id)}`);
  }

  public outputs(response: Json): Json[] {
    if (!Array.isArray(response.steps)) throw new ProviderFailure("INVALID", true);
    return response.steps
      .map(record)
      .filter((step) => step.type === "model_output")
      .flatMap((step) => {
        if (!Array.isArray(step.content)) throw new ProviderFailure("INVALID", true);
        return step.content.map(record);
      });
  }

  private status(response: Json): JobStatus {
    switch (response.status) {
      case "queued":
        return "queued";
      case "in_progress":
        return "running";
      case "completed":
        return "succeeded";
      case "refused":
        return "refused";
      case "failed": {
        const error = response.error === undefined ? {} : record(response.error);
        return error.code === "content_policy_violation" || error.code === "safety"
          ? "refused"
          : "failed";
      }
      case "cancelled":
        return "failed";
      default:
        throw new ProviderFailure("INVALID", true);
    }
  }

  private decode(encoded: string): Uint8Array {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0)
      throw new ProviderFailure("INVALID", true);
    return new Uint8Array(Buffer.from(encoded, "base64"));
  }
}
