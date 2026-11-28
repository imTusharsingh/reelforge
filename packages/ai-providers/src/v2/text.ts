import { redactString } from "@reelforge/observability";
import { ProviderFailure, record, requiredString } from "./http.js";
import { Interactions } from "./interactions.js";
import type { TextCompletion, TextPort, TextSpec } from "./ports.js";

/** The provider completed the call and returned billing evidence, but no usable output. */
export class InvalidCompletedText extends ProviderFailure {
  public readonly validationError: string;
  public readonly rawOutputPreview: string;

  public constructor(
    public readonly providerJobId: string | null,
    public readonly usage: Record<string, unknown>,
    public readonly dispatchKey: string,
    reason: string,
    rawOutput: string,
  ) {
    super("INVALID", true);
    this.validationError = diagnosticPreview(reason || "Invalid text output", 512);
    this.rawOutputPreview = diagnosticPreview(rawOutput, 1024);
  }
}

function diagnosticPreview(value: string, limit: number): string {
  const safe = redactString(value)
    .replace(/\b(?:AIza|AQ\.|xai-)[\w-]{20,}/g, "[REDACTED]")
    .replaceAll("\0", "�");
  return safe.length > limit ? safe.slice(0, limit - 1).toWellFormed() + "…" : safe.toWellFormed();
}

export class GeminiText implements TextPort {
  public constructor(
    private readonly client: Interactions,
    private readonly model: string,
  ) {}
  public async complete<T>(
    spec: TextSpec<T>,
    key: string,
  ): Promise<{ output: T; providerJobId: string; usage: Record<string, unknown> }> {
    const result = await this.synchronous(spec, key);
    return {
      output: result.output,
      providerJobId: result.providerJobId ?? key,
      usage: result.usage,
    };
  }

  public completePaid<T>(
    spec: TextSpec<T>,
    dispatchKey: string,
    onBodySent: () => Promise<void> = (): Promise<void> => Promise.resolve(),
  ): Promise<TextCompletion<T>> {
    return this.synchronous(spec, dispatchKey, onBodySent);
  }

  private async synchronous<T>(
    spec: TextSpec<T>,
    key: string,
    onBodySent?: () => Promise<void>,
  ): Promise<TextCompletion<T>> {
    if (!key.trim() || !spec.prompt.trim()) throw new ProviderFailure("INVALID", false);
    const response = await this.client.result(
      {
        model: this.model,
        input: [{ type: "text", text: spec.prompt }, ...(spec.media ?? [])],
        ...(spec.systemPrompt ? { system_instruction: spec.systemPrompt } : {}),
        ...(spec.grounding ? { tools: [{ type: "google_search" }] } : {}),
        response_format: { type: "text", mime_type: "application/json", schema: spec.jsonSchema },
      },
      key,
      onBodySent,
    );
    // Unstored completions may omit id. The dispatch key is local evidence, never a Google ID.
    const providerJobId =
      typeof response.id === "string" && response.id.trim() ? response.id : null;
    return {
      ...this.parseResponse(response, spec.parse, {
        dispatchKey: key,
        providerJobId: onBodySent ? providerJobId : (providerJobId ?? key),
      }),
      providerJobId,
      dispatchKey: key,
    };
  }

  public async submit<T>(spec: TextSpec<T>, key: string): Promise<{ providerJobId: string }> {
    if (!spec.prompt.trim()) throw new ProviderFailure("INVALID", false);
    return this.client.submit(
      {
        model: this.model,
        input: [{ type: "text", text: spec.prompt }, ...(spec.media ?? [])],
        ...(spec.systemPrompt ? { system_instruction: spec.systemPrompt } : {}),
        ...(spec.grounding ? { tools: [{ type: "google_search" }] } : {}),
        response_format: { type: "text", mime_type: "application/json", schema: spec.jsonSchema },
      },
      key,
    );
  }
  public poll(id: string): ReturnType<Interactions["poll"]> {
    return this.client.poll(id);
  }
  public async fetch<T>(
    id: string,
    parse: (value: unknown) => T,
  ): Promise<{ output: T; usage: Record<string, unknown> }> {
    return this.parseResponse(await this.client.get(id), parse);
  }
  private parseResponse<T>(
    response: Record<string, unknown>,
    parse: (value: unknown) => T,
    completion?: { dispatchKey: string; providerJobId: string | null },
  ): { output: T; usage: Record<string, unknown> } {
    if (response.status === "refused") throw new ProviderFailure("REFUSAL", true);
    if (response.status !== "completed") throw new ProviderFailure("INVALID", true);
    let output = "";
    try {
      output = this.client
        .outputs(response)
        .filter((item) => item.type === "text")
        .map((item) => requiredString(item.text))
        .join("");
      return {
        output: parse(JSON.parse(output) as unknown),
        usage: response.usage ? record(response.usage) : {},
      };
    } catch (error) {
      if (!completion) throw new ProviderFailure("INVALID", true);
      const usage = response.usage;
      // V8 sometimes quotes a partial input token, which cannot be reliably redacted in isolation.
      const reason =
        error instanceof SyntaxError && error.message.endsWith("is not valid JSON")
          ? "Unexpected token in JSON output"
          : error instanceof Error
            ? error.message
            : "Could not parse text output";
      throw new InvalidCompletedText(
        completion.providerJobId,
        usage && typeof usage === "object" && !Array.isArray(usage) ? record(usage) : {},
        completion.dispatchKey,
        reason,
        output,
      );
    }
  }
}
