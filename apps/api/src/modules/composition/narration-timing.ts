import { narratorPaceMax, type AlignedWord, type ChannelBrief } from "@reelforge/contracts";

export function maximumCorrectionPace(pinnedPace: number): number {
  return Math.min(pinnedPace * 1.12, narratorPaceMax);
}

// A standard explainer aims for 1–2 seconds of outro. Allow up to four seconds
// before rejecting to leave room for natural pauses and alignment uncertainty.
export function narrationPacingFailure(
  format: ChannelBrief["formatKey"],
  duration: number,
  words: readonly AlignedWord[],
): string | undefined {
  const end = words.at(-1)?.end;
  if (end === undefined) return "The delivered Short has no aligned narration.";
  if (end > duration)
    return `The last word ends at ${end.toFixed(2)}s, after the ${duration.toFixed(2)}s cut.`;
  if (format !== "explainer") return;
  if (duration - end > 4)
    return `Narration ends at ${end.toFixed(1)}s in a ${duration.toFixed(1)}s Short. Shorten the outro or revise the narration before review.`;
}

export function shortestExplainerCut(planned: number): number {
  return Math.max(30, Math.ceil(planned - 10));
}

/** Select a supported cut around the planned length without trimming the source audio. */
export function explainerCut(
  planned: number,
  audioEnd: number,
  spokenEnd: number,
): number | undefined {
  if (audioEnd <= planned && spokenEnd < planned && planned - spokenEnd <= 4)
    return Number.isInteger(planned) ? planned : undefined;
  const longest = Math.min(45, planned + 5);
  const cut = Math.ceil(Math.max(shortestExplainerCut(planned), spokenEnd + 2, audioEnd));
  return cut <= longest && cut - spokenEnd <= 4 ? cut : undefined;
}
