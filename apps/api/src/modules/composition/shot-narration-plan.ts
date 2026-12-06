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
  pinnedSeconds?: readonly number[],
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
  const limits = segments.map((_, index) =>
    Math.min(
      maxProviderSeconds * fps,
      Math.floor((pinnedSeconds?.[index] ?? maxProviderSeconds) * fps),
    ),
  );
  if (
    (pinnedSeconds && pinnedSeconds.length !== segments.length) ||
    limits.some((cap) => !Number.isFinite(cap) || cap < 1)
  )
    return undefined;
  return fitWindows(speechBoundaries(segments, words, endFrame), limits);
}

type Boundary = { lo: number; hi: number; preferred: number };

function speechBoundaries(
  segments: readonly string[][],
  words: readonly AlignedWord[],
  endFrame: number,
): Boundary[] {
  let consumed = 0;
  return [
    { lo: 0, hi: 0, preferred: 0 },
    ...segments.map((segment) => {
      consumed += segment.length;
      const right = words[consumed];
      const lo = right ? Math.ceil(words[consumed - 1]!.end * fps) : endFrame;
      const hi = right ? Math.floor(right.start * fps) : endFrame;
      return { lo, hi, preferred: Math.round((lo + hi) / 2) };
    }),
  ];
}

function fitWindows(
  boundaries: Boundary[],
  caps: readonly number[],
): NarratedShotWindow[] | undefined {
  // Work backward so each allowed cut leaves a usable interval for every following shot.
  // With integral frames and contiguous ranges, the reachable predecessor range is exact.
  for (let i = caps.length - 1; i >= 0; i--) {
    const current = boundaries[i]!;
    const next = boundaries[i + 1]!;
    if (next.lo > next.hi) return undefined;
    current.lo = Math.max(current.lo, next.lo - caps[i]!);
    current.hi = Math.min(current.hi, next.hi - 1);
  }
  if (boundaries[0]!.lo > boundaries[0]!.hi) return undefined;

  let cursor = 0;
  return caps.map((cap, index) => {
    const { lo, hi, preferred } = boundaries[index + 1]!;
    const end = Math.min(Math.min(hi, cursor + cap), Math.max(lo, cursor + 1, preferred));
    const shot = {
      startFrame: cursor,
      endFrame: end,
      providerSeconds: Math.max(minProviderSeconds, Math.ceil((end - cursor) / fps)),
    };
    cursor = end;
    return shot;
  });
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
    adjustRequests ? undefined : shots.map((shot) => shot.durationSeconds),
  );
  return plan?.map((shot) => shot.endFrame - shot.startFrame);
}
