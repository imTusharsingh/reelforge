/** Server credentials are an explicitly enabled local tool, never a hosted workspace fallback. */
export function allowsLocalProviderKeys(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "development" && env.REELFORGE_ALLOW_LOCAL_AI_KEYS === "true";
}
