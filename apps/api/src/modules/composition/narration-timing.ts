import type { AlignedWord, ChannelBrief } from "@reelforge/contracts";

// A standard explainer aims for 1–2 seconds of outro. Allow up to four seconds
// before rejecting to leave room for natural pauses and alignment uncertainty.
export function narrationPacingFailure(
  format: ChannelBrief["formatKey"],
  duration: number,
  words: readonly AlignedWord[],
): string | undefined {
  if (format !== "explainer") return;
  const end = words.at(-1)?.end;
  if (end !== undefined && duration - end > 4)
    return `Narration ends at ${end.toFixed(1)}s in a ${duration.toFixed(1)}s Short. Shorten the outro or revise the narration before review.`;
}
