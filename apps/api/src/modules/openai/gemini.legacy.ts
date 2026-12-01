import {
  ProviderError,
  ProviderHttp,
  Interactions,
  GeminiText,
  ProviderFailure,
  record,
  type LlmRequest,
  type LlmResponse,
  type CapabilityMetadata,
  providerKeyIssue,
} from "@reelforge/ai-providers";

import type {
  InsightNarrativeInput,
  InsightNarrativeResult,
  InsightReportLlmPort,
} from "../performance-intelligence/performance-intelligence.ports.js";

const INSIGHT_SYSTEM_PROMPT =
  "Return JSON with a narrative string grounded only in the supplied performance evidence. Do not invent metrics.";

export class GeminiInsightReportLlm implements InsightReportLlmPort {
  public readonly capability: CapabilityMetadata = {
    providerId: "gemini",
    capabilityId: "insight-report",
    kind: "llm",
    input: ["text"],
    output: ["json"],
    supportsReferenceImages: false,
    asynchronous: false,
    polling: false,
    regions: ["global"],
    costModel: { currency: "USD", unit: "request", amount: 2 },
  };

  public constructor(
    private readonly key: string,
    private readonly model: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  public isConfigured(): boolean {
    return !!this.model.trim() && !providerKeyIssue("gemini", this.key);
  }

  public async generate(input: InsightNarrativeInput): Promise<InsightNarrativeResult> {
    const { correlationId } = input;
    const issue = providerKeyIssue("gemini", this.key);
    if (issue || !this.model.trim())
      throw new ProviderError(
        issue ?? "NOT_CONFIGURED",
        "Gemini model and key are required",
        correlationId,
        {
          providerCalled: false,
        },
      );
    const result = await geminiLegacyText(
      this.key,
      this.model,
      this.fetcher,
      { prompt: JSON.stringify(input), correlationId },
      INSIGHT_SYSTEM_PROMPT,
    );
    const output = record(result.output);
    if (typeof output.narrative !== "string" || !output.narrative.trim())
      throw new ProviderError("UNKNOWN", "Gemini insight response is invalid", correlationId, {
        providerCalled: true,
      });
    return { narrative: output.narrative, provenance: result.metadata };
  }
}

function client(key: string, fetcher: typeof fetch): Interactions {
  return new Interactions(new ProviderHttp(key, "gemini", fetcher, 120000), {
    save: async (): Promise<never> => {
      throw new Error("Legacy flow stores media through M04");
    },
  });
}
async function geminiLegacyText(
  key: string,
  model: string,
  fetcher: typeof fetch,
  request: LlmRequest,
  systemPrompt: string,
): Promise<LlmResponse> {
  try {
    const result = await new GeminiText(client(key, fetcher), model).complete(
      { prompt: request.prompt, systemPrompt, jsonSchema: { type: "object" }, parse: record },
      request.correlationId,
    );
    return {
      output: result.output,
      providerRequestId: result.providerJobId,
      metadata: { modelVersion: model, promptVersion: "gemini-interactions-v1", cost: null },
    };
  } catch (error) {
    throw legacyFailure(error, request.correlationId);
  }
}
function legacyFailure(error: unknown, correlationId: string): ProviderError {
  const failure = error instanceof ProviderFailure ? error : new ProviderFailure("INVALID", true);
  return new ProviderError(
    failure.kind === "NOT_CONFIGURED" || failure.kind === "INVALID_KEY"
      ? failure.kind
      : failure.kind === "OUTAGE" || failure.kind === "RATE_LIMIT"
        ? "PROVIDER_UNAVAILABLE"
        : "PROVIDER_REJECTED",
    failure.message,
    correlationId,
    { providerCalled: failure.dispatched },
  );
}
