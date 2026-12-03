import type { AlignedWord } from "@reelforge/contracts";
import { describe, expect, it } from "vitest";
import { narratedShotPlan } from "./shot-narration-plan.js";

const lines = ["hook", "one", "two", "three", "payoff", "follow"];
const timed = (ends: number[]): AlignedWord[] =>
  lines.map((text, i) => ({ text, start: (ends[i - 1] ?? 0) + 0.25, end: ends[i]! }));

describe("narration-aligned shot plans", () => {
  it.each([
    { measured: [4.9, 13.2, 22, 26.5, 33.2, 39.4], actual: 42 },
    { measured: [3, 10, 19, 26, 35, 42], actual: 45 },
  ])(
    "aligns every shot and the CTA to actual voice in a $actual-second cut",
    ({ measured, actual }) => {
      const words = timed(measured);
      const plan = narratedShotPlan(lines, words, actual)!;
      expect(plan).toHaveLength(6);
      expect(plan.at(-1)?.endFrame).toBe(actual * 24);
      expect(plan.at(0)?.startFrame).toBe(0);
      for (const [i, shot] of plan.entries()) {
        expect(shot.startFrame / 24).toBeLessThanOrEqual(words[i]!.start);
        expect(shot.endFrame / 24).toBeGreaterThanOrEqual(words[i]!.end);
        expect(shot.endFrame - shot.startFrame).toBeLessThanOrEqual(shot.providerSeconds * 24);
        if (plan[i + 1]) expect(shot.endFrame).toBe(plan[i + 1]!.startFrame);
      }
    },
  );

  it("does not cut through speech or force an overlong request into a provider limit", () => {
    expect(narratedShotPlan(lines, timed([4, 11, 17, 23, 28, 38]), 30)).toBeUndefined();
    expect(narratedShotPlan(lines, timed([11, 17, 22, 27, 31, 36]), 40)).toBeUndefined();
    const wrongWords = timed([4.9, 13.2, 22, 26.5, 33.2, 39.4]);
    wrongWords[4]!.text = "not the same word";
    expect(narratedShotPlan(lines, wrongWords, 42)).toBeUndefined();
  });
});
