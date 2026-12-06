import { NarratorPaceSchema, type PlanningRequest, type ShotSpec } from "@reelforge/contracts";
import type { JsonValue } from "@reelforge/config-engine";

// The director uses the first label in each row. The screen also accepts the listed variants.
const visualExclusions = [
  ["real people", "real person", "photorealistic real people", "photorealistic real person"],
  ["celebrities", "celebrity"],
  ["celebrity likenesses", "celebrity likeness"],
  ["brands", "brand"],
  ["brand logos", "brand logo", "brands logos", "brands logo"],
  ["people"],
  ["logos", "logo"],
  ["motion blur"],
  ["text"],
  ["blurry", "blur"],
  ["low quality"],
  ["text artifacts", "text artifact"],
  ["watermarks", "watermark"],
  ["recognizable celebrity faces", "real recognizable celebrity faces"],
  ["low resolution", "low-res"],
  ["distorted hands"],
  ["fingerprints"],
  ["smudges"],
  ["poor rendering"],
  ["low poly", "low-poly"],
] as const;
const exclusionLabels = new Set<string>(visualExclusions.flat());
export const directorExclusionLabels = visualExclusions.map(([label]) => label).join(", ");

/** Exempt the whole list only if every item is a known visual exclusion. */
function isGenericExclusionList(subjects: string): boolean {
  return subjects
    .trim()
    .split(/[,;\r\n\u2028\u2029]\s*(?:(?:and|or) )?| (?:and|or) /u)
    .every((item) => exclusionLabels.has(item.trim().replace(/^no /u, "").replace(/\.$/u, "")));
}

function normalizePlanningText(text: string): string {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase("en")
    .replace(/[\p{Zs}\t]+/gu, " ");
}

/** Keep field boundaries and proximity while preserving whitespace inside each value. */
function planningText(value: JsonValue): string {
  if (value !== null && typeof value === "object")
    return Object.values(value).map(planningText).join(", ");
  return String(value);
}

/** Local preflight runs before dispatch; all generated prompts are screened again before images. */
export function screenPlanningContent(
  request: PlanningRequest,
  content: JsonValue,
  kind: "depiction" | "exclusion" = "depiction",
): void {
  const normalized = normalizePlanningText(planningText(content));
  const banned = [
    ...request.brief.guardrails.bannedTopics,
    ...request.brief.guardrails.topicsToAvoid,
    ...request.brief.styleBible.bannedVisuals,
  ];
  if (banned.some((topic) => normalized.includes(normalizePlanningText(topic))))
    throw new Error("Banned topic or visual");
  if (
    !(kind === "exclusion" && typeof content === "string" && isGenericExclusionList(normalized)) &&
    /\b(real (?:person|people)|celebrit(?:y|ies)|brands?|elon musk|taylor swift|donald trump|barack obama|narendra modi|nike|apple inc|coca-cola|disney|microsoft|google|adidas|adele|beyoncé|drake|marie curie|albert einstein|steve jobs)\b/iu.test(
      normalized,
    )
  )
    throw new Error("Real people and brands are prohibited");
  if (
    /\b(ai|virtual|robot|persona|avatar)\b.{0,80}\b(doctor|physician|lawyer|health advice|legal advice|financ(?:e|ial) advis[oe]r|political advice)\b/isu.test(
      normalized,
    ) ||
    /\b(financ(?:e|ial) advis[oe]r|doctor|physician|lawyer|political advis[oe]r)\b.{0,80}\b(ai|virtual|robot|persona|avatar)\b/isu.test(
      normalized,
    )
  )
    throw new Error("Persona advice is prohibited");
  if (/\b(lyrics|in the style of|artist voice|sing like)\b/iu.test(normalized))
    throw new Error("Artist and lyric requests are prohibited");
}

export function screenPlanningShot(request: PlanningRequest, shot: ShotSpec): void {
  const { negativePrompt, ...depictions } = shot;
  screenPlanningContent(request, depictions);
  screenPlanningContent(request, negativePrompt, "exclusion");
}

export function validatePlanningAccess(
  context: { workspaceId: string; role: string },
  request: PlanningRequest,
): void {
  if (request.brief.workspaceId !== context.workspaceId || context.role === "VIEWER")
    throw new Error("Owned Brief and editor permission required");
  if (!request.brief.narratorVoice) throw new Error("Channel narrator voice required");
  NarratorPaceSchema.parse(request.brief.narratorVoice.pace);
  if (request.brief.languages.script !== request.brief.languages.narration)
    throw new Error("Script and narration must use the same Brief language");
  const fields = [
    request.idea,
    request.brief.topic,
    request.brief.niche,
    request.brief.audience,
    request.brief.styleBible.visualStyle,
    ...request.brief.styleBible.palette,
  ];
  for (const field of fields) screenPlanningContent(request, field);
}
