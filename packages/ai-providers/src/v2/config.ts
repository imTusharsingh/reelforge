export type ProviderModels = Readonly<{
  video: string;
  image: string;
  text: string;
  tts: string;
  music: string;
  xaiVideo: string;
}>;
export const defaultProviderModels: ProviderModels = Object.freeze({
  video: "gemini-omni-1.2-flash",
  image: "gemini-nano-banana-2.1",
  text: "gemini-3.8-flash",
  tts: "gemini-3.8-flash-tts",
  music: "lyria-3.5",
  xaiVideo: "grok-imagine-video-1.5",
});

// Each admitted model must match a supported adapter, capabilities and our pricing.
export const providerModelOptions: Readonly<Record<keyof ProviderModels, readonly string[]>> =
  Object.freeze({
    video: Object.freeze([defaultProviderModels.video]),
    image: Object.freeze([defaultProviderModels.image]),
    text: Object.freeze([defaultProviderModels.text]),
    tts: Object.freeze([defaultProviderModels.tts]),
    music: Object.freeze([defaultProviderModels.music]),
    xaiVideo: Object.freeze([defaultProviderModels.xaiVideo]),
  });

export function parseProviderModels(value: unknown): ProviderModels | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const selected = value as Record<string, unknown>;
  const keys = Object.keys(providerModelOptions) as (keyof ProviderModels)[];
  if (
    Object.keys(selected).length !== keys.length ||
    !keys.every((key) => {
      const model = selected[key];
      return (
        Object.hasOwn(selected, key) &&
        typeof model === "string" &&
        providerModelOptions[key].includes(model)
      );
    })
  )
    return null;
  return Object.fromEntries(keys.map((key) => [key, selected[key]])) as ProviderModels;
}

// Gemini issues both standard keys and authorization keys.
const keyPrefixes = {
  gemini: /^(?:AIza|AQ\.)/,
  xai: /^xai-/,
};

export function providerKeyIssue(
  vendor: keyof typeof keyPrefixes,
  key: string | undefined,
): "NOT_CONFIGURED" | "INVALID_KEY" | undefined {
  if (key === undefined || key === "") return "NOT_CONFIGURED";
  const prefix = key.match(keyPrefixes[vendor])?.[0];
  if (!prefix || /\s/.test(key)) return "INVALID_KEY";
  const payload = key.slice(prefix.length);
  if (
    !/^[A-Za-z0-9_-]{20,}$/.test(payload) ||
    /fake|placeholder|your[-_]?key|xxx|changeme/i.test(payload) ||
    /^[0_-]+$/.test(payload)
  )
    return "INVALID_KEY";
  return undefined;
}
