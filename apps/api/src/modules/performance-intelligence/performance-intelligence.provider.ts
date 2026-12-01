import { ConflictException } from "@nestjs/common";
import { GeminiInsightReportLlm } from "../openai/gemini.legacy.js";
import { ProviderKeyUnavailable, type ProviderKeys } from "../openai/provider-keys.js";
import { workspaceModelsInvalidCode, type WorkspaceModels } from "../openai/workspace-models.js";
import {
  NotConfiguredInsightReportLlm,
  type InsightReportLlmFactory,
} from "./performance-intelligence.ports.js";

export function workspaceInsightLlm(
  keys: Pick<ProviderKeys, "insightKey">,
  models: Pick<WorkspaceModels, "resolve">,
): InsightReportLlmFactory {
  return async (context) => {
    const key = await keys.insightKey(context).catch((error: unknown) => {
      if (!(error instanceof ProviderKeyUnavailable)) throw error;
      return undefined;
    });
    if (!key) return new NotConfiguredInsightReportLlm();
    try {
      const { text } = await models.resolve(context);
      return new GeminiInsightReportLlm(key, text);
    } catch (error) {
      if (!invalidSavedModels(error)) throw error;
      return new NotConfiguredInsightReportLlm();
    }
  };
}

function invalidSavedModels(error: unknown): boolean {
  if (!(error instanceof ConflictException)) return false;
  const response = error.getResponse();
  return (
    typeof response === "object" &&
    "code" in response &&
    response.code === workspaceModelsInvalidCode
  );
}
