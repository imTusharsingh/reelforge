import type { AlignedWord } from "@reelforge/contracts";

const fps = 24;
export const minProviderSeconds = 3;
export const maxProviderSeconds = 10;
const tokens = (text: string): string[] => text.trim().split(/\s+/u).filter(Boolean);

export type NarratedShotWindow = {
  startFrame: number;
  endFrame: number;
  providerSeconds: number;
};

/**
 * Choose visual cuts in the silence between spoken lines, not in proportion to the original storyboard.
 * The provider clip can be longer than its edit window. Never justify an undersized clip with a freeze.
 * Return no plan if the measured speech cannot be matched or the shots need to be split.
 */
export function narratedShotPlan(
  lines: readonly string[],
  words: readonly AlignedWord[],
  deliverySeconds: number,
): NarratedShotWindow[] | undefined {
  if (!Number.isInteger(deliverySeconds) || deliverySeconds < 30 || deliverySeconds > 45)
    return undefined;
  const segments = lines.map(tokens);
  const text = segments.flat();
  if (
    !segments.length ||
    segments.some((segment) => !segment.length) ||
    text.length !== words.length
  )
    return undefined;
  if (
    words.some(
      (word, index) =>
        word.text !== text[index] ||
        !Number.isFinite(word.start) ||
        !Number.isFinite(word.end) ||
        word.start < (words[index - 1]?.end ?? 0) ||
        word.end <= word.start,
    )
  )
    return undefined;

  const endFrame = deliverySeconds * fps;
  if (Math.ceil(words.at(-1)!.end * fps) >= endFrame) return undefined;
  let consumed = 0;
  let cursor = 0;
  const windows: NarratedShotWindow[] = [];
  for (const segment of segments) {
    consumed += segment.length;
    const left = words[consumed - 1]!;
    const right = words[consumed];
    const lo = Math.ceil(left.end * fps);
    const hi = right ? Math.floor(right.start * fps) : endFrame;
    if (lo > hi) return undefined;
    const boundary = right ? Math.round((lo + hi) / 2) : endFrame;
    const frames = boundary - cursor;
    const providerSeconds = Math.max(minProviderSeconds, Math.ceil(frames / fps));
    if (frames <= 0 || providerSeconds > maxProviderSeconds) return undefined;
    windows.push({ startFrame: cursor, endFrame: boundary, providerSeconds });
    cursor = boundary;
  }
  return windows;
}

export function fittingShotFrames(
  shots: readonly { voLine: string; durationSeconds: number }[],
  words: readonly AlignedWord[],
  deliverySeconds: number,
  adjustRequests: boolean,
): number[] | undefined {
  const plan = narratedShotPlan(
    shots.map((shot) => shot.voLine),
    words,
    deliverySeconds,
  );
  const frames = plan?.map((shot) => shot.endFrame - shot.startFrame);
  if (
    frames &&
    (adjustRequests || frames.every((length, i) => length / fps <= shots[i]!.durationSeconds))
  )
    return frames;
}
