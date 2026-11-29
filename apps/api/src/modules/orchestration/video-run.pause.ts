import { HttpException } from "@nestjs/common";
import { ProviderFailure } from "@reelforge/ai-providers";
import { z } from "zod";
import { LocalAssemblyFailure } from "../composition/local-assembly-failure.js";

const pauseCode = z.enum([
  "BUDGET_CAP",
  "BUDGET_EXHAUSTED",
  "BUDGET_POLICY_UNAVAILABLE",
  "BUDGET_CURRENCY_MISMATCH",
  "PROVIDER_RATE_LIMIT",
  "MEDIA_TOOL_UNAVAILABLE",
  "PROVIDER_REFUSED",
  "PROVIDER_FAILED",
  "PROVIDER_OUTAGE",
  "BUDGET_TIMEZONE_INVALID",
]);
export function generationPause(error: unknown): string {
  if (error instanceof LocalAssemblyFailure) return error.code;
  if (error instanceof ProviderFailure) {
    if (error.kind === "REFUSAL" || error.kind === "NEEDS_HUMAN") return "PROVIDER_REFUSED";
    return `PROVIDER_${error.kind}`;
  }
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (typeof response === "object" && "code" in response) {
      const parsed = pauseCode.safeParse(response.code);
      if (parsed.success) return parsed.data;
    }
  }
  return "GENERATION_FAILED";
}
