import { ConflictException } from "@nestjs/common";
import {
  defaultProviderModels,
  parseProviderModels,
  type ProviderModels,
} from "@reelforge/ai-providers";

/** Legacy runs resolve only the shipped defaults, never the workspace's current selection. */
export function runProviderModels(snapshot: unknown): ProviderModels {
  if (!snapshot || typeof snapshot !== "object" || !("providerModels" in snapshot))
    return defaultProviderModels;
  const models = parseProviderModels(snapshot.providerModels);
  if (!models) throw new ConflictException("The run's provider model configuration is unavailable");
  return models;
}
