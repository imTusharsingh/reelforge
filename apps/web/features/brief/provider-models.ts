export const modelPurposes = ["video", "image", "text", "tts", "music", "xaiVideo"] as const;
export type ModelPurpose = (typeof modelPurposes)[number];
export type ModelSelection = Record<ModelPurpose, string>;
export type WorkspaceModels = {
  selected: ModelSelection;
  defaults: ModelSelection;
  options: Record<ModelPurpose, string[]>;
  needsRepair?: boolean;
};

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid model settings.");
  return value as Record<string, unknown>;
}

function own(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function choices<T>(value: unknown, parse: (value: unknown) => T): Record<ModelPurpose, T> {
  const data = record(value);
  if (Object.keys(data).length !== modelPurposes.length) throw new Error("Invalid model settings.");
  return Object.fromEntries(
    modelPurposes.map((purpose) => [purpose, parse(own(data, purpose))]),
  ) as Record<ModelPurpose, T>;
}

function modelId(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim())
    throw new Error("Invalid model settings.");
  return value;
}

function optionsFor(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("Invalid model settings.");
  const parsed = value.map(modelId);
  if (new Set(parsed).size !== parsed.length) throw new Error("Invalid model settings.");
  return parsed;
}

export function parseWorkspaceModels(value: unknown): WorkspaceModels {
  const data = record(value);
  const needsRepair = own(data, "needsRepair");
  const hasRepair = Object.hasOwn(data, "needsRepair");
  if (
    Object.keys(data).length !== (hasRepair ? 4 : 3) ||
    (hasRepair && typeof needsRepair !== "boolean")
  )
    throw new Error("Invalid model settings.");
  const selected = choices(own(data, "selected"), modelId);
  const defaults = choices(own(data, "defaults"), modelId);
  const options = choices(own(data, "options"), optionsFor);
  if (
    modelPurposes.some(
      (purpose) =>
        !options[purpose].includes(selected[purpose]) ||
        !options[purpose].includes(defaults[purpose]),
    )
  )
    throw new Error("Invalid model settings.");
  if (needsRepair === true && !matchesModels(selected, defaults))
    throw new Error("Invalid model settings.");
  return {
    selected,
    defaults,
    options,
    ...(typeof needsRepair === "boolean" ? { needsRepair } : {}),
  };
}

export function matchesModels(a: ModelSelection, b: ModelSelection): boolean {
  return modelPurposes.every((purpose) => a[purpose] === b[purpose]);
}
