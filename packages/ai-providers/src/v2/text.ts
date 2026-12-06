import { isSecretKey, REDACTED, redactString } from "@reelforge/observability";
import { ProviderFailure, record, requiredString } from "./http.js";
import { Interactions } from "./interactions.js";
import type { BackgroundTextResult, TextCompletion, TextPort, TextSpec } from "./ports.js";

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

// A completed JSON value can still be followed by unrelated fields or malformed output.
// Only resume copying once the entire sensitive value has a verified boundary.
function sensitiveValueEnd(input: string, start: number): number {
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[[\]{}]|[^"[\]{}\s,]+|[\s,]+/gy;
  tokens.lastIndex = start;
  let depth = 0;
  do {
    const token = tokens.exec(input)?.[0];
    if (!token) return input.length;
    if (token === "[" || token === "{") depth++;
    if (token === "]" || token === "}") depth--;
  } while (depth > 0);
  const separator = /\s*(?:[,}\]]|$)/y;
  separator.lastIndex = tokens.lastIndex;
  if (!separator.test(input)) return input.length;
  try {
    JSON.parse(input.slice(start, tokens.lastIndex));
    return tokens.lastIndex;
  } catch {
    return input.length;
  }
}

function redactDiagnosticFields(input: string): string {
  const fields = /(?:[{,]\s*("(?:[^"\\]|\\[\s\S])*")|(?<![\w-])([\w-]+)(?:\\?["'])?)\s*:\s*/g;
  let output = "";
  let copied = 0;
  for (let match = fields.exec(input); match; match = fields.exec(input)) {
    let key = match[2];
    if (match[1]) {
      try {
        key = JSON.parse(match[1]) as string;
      } catch {
        // Mask the value when a malformed escape prevents identifying the key.
      }
    }
    if (key !== undefined && !isSecretKey(key)) continue;
    output += input.slice(copied, fields.lastIndex) + JSON.stringify(REDACTED);
    copied = sensitiveValueEnd(input, fields.lastIndex);
    fields.lastIndex = copied;
  }
  return output + input.slice(copied);
}

function diagnosticPreview(value: string, limit: number): string {
  const safe = redactString(redactDiagnosticFields(value))
    .replace(/\b(?:AIza|AQ\.|xai-)[\w-]{20,}/g, "[REDACTED]")
    .replaceAll("\0", "�");
  return safe.length > limit ? safe.slice(0, limit - 1).toWellFormed() + "…" : safe.toWellFormed();
}

function textBody<T>(spec: TextSpec<T>, model: string): Record<string, unknown> {
  return {
    model,
    input: [{ type: "text", text: spec.prompt }, ...(spec.media ?? [])],
    ...(spec.systemPrompt ? { system_instruction: spec.systemPrompt } : {}),
    ...(spec.grounding ? { tools: [{ type: "google_search" }] } : {}),
    response_format: { type: "text", mime_type: "application/json", schema: spec.jsonSchema },
  };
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
    timeoutMs?: number,
  ): Promise<TextCompletion<T>> {
    return this.synchronous(spec, dispatchKey, onBodySent, timeoutMs);
  }

  public submitPaidBackground<T>(
    spec: TextSpec<T>,
    dispatchKey: string,
    onBodySent: () => Promise<void>,
  ): Promise<string> {
    if (!dispatchKey.trim() || !spec.prompt.trim()) throw new ProviderFailure("INVALID", false);
    return this.client.submitPaidText(textBody(spec, this.model), dispatchKey, onBodySent);
  }

  public async readBackground<T>(
    providerJobId: string,
    dispatchKey: string,
    parse: (value: unknown) => T,
  ): Promise<BackgroundTextResult<T>> {
    if (!dispatchKey.trim() || providerJobId === dispatchKey)
      throw new ProviderFailure("INVALID", false);
    const response = await this.client.get(providerJobId);
    if (response.id !== providerJobId) throw new ProviderFailure("INVALID", true);
    switch (response.status) {
      case "queued":
      case "in_progress":
        return { status: "pending" };
      case "failed":
      case "cancelled":
      case "refused":
        return {
          status: "terminal-without-output",
          providerStatus: response.status,
          usage: response.usage ? record(response.usage) : {},
        };
      case "completed":
        return {
          status: "completed",
          result: {
            ...this.parseResponse(response, parse, { dispatchKey, providerJobId }),
            providerJobId,
            dispatchKey,
          },
        };
      default:
        throw new ProviderFailure("INVALID", true);
    }
  }

  private async synchronous<T>(
    spec: TextSpec<T>,
    key: string,
    onBodySent?: () => Promise<void>,
    timeoutMs?: number,
  ): Promise<TextCompletion<T>> {
    if (!key.trim() || !spec.prompt.trim()) throw new ProviderFailure("INVALID", false);
    const response = await this.client.result(
      textBody(spec, this.model),
      key,
      onBodySent,
      timeoutMs,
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
    return this.client.submit(textBody(spec, this.model), key);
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
