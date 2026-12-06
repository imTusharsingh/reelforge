import type { AlignedWord } from "@reelforge/contracts";
import { describe, expect, it } from "vitest";
import { fittingShotFrames, narratedShotPlan } from "./shot-narration-plan.js";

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

it("fits a 38.9-second narration without lengthening any pinned clip", () => {
  const shots = [6, 7, 8, 8, 7, 9].map((durationSeconds, i) => ({
    durationSeconds,
    voLine: lines[i]!,
  }));
  const starts = [0.25, 6.5, 12.3, 20, 25.9, 32.8];
  const ends = [5.8, 12, 19.8, 25.6, 32.4, 38.9];
  const words = lines.map((text, i) => ({ text, start: starts[i]!, end: ends[i]! }));
  const result = fittingShotFrames(shots, words, 41, false);
  expect(result).toHaveLength(6);
  let boundary = 0;
  for (const [i, length] of result!.entries()) {
    expect(boundary / 24).toBeLessThanOrEqual(words[i]!.start);
    boundary += length;
    expect(boundary / 24).toBeGreaterThanOrEqual(words[i]!.end);
    expect(length).toBeLessThanOrEqual(shots[i]!.durationSeconds * 24);
  }
  expect(boundary).toBe(41 * 24);
  expect(
    fittingShotFrames([{ ...shots[0]!, durationSeconds: 5 }, ...shots.slice(1)], words, 41, false),
  ).toBeUndefined();
});

it("moves a midpoint to keep the first provider clip at ten seconds or less", () => {
  const beats = ["one", "two", "three", "four"];
  const words = [
    { text: "one", start: 0, end: 8.5 },
    { text: "two", start: 12, end: 16 },
    { text: "three", start: 17, end: 23 },
    { text: "four", start: 24, end: 29 },
  ];
  const plan = narratedShotPlan(beats, words, 31);
  expect(plan?.[0]).toEqual({ startFrame: 0, endFrame: 240, providerSeconds: 10 });
  expect(plan?.at(-1)?.endFrame).toBe(31 * 24);
});

it("leaves enough timeline for a tight final clip by working back from the last frame", () => {
  const beats = ["one", "two", "three", "four"];
  const words = [
    { text: "one", start: 0.25, end: 8 },
    { text: "two", start: 11, end: 18 },
    { text: "three", start: 21, end: 28 },
    { text: "four", start: 31, end: 35 },
  ];
  expect(
    narratedShotPlan(beats, words, 36, [10, 10, 10, 6])?.map(({ endFrame }) => endFrame),
  ).toEqual([240, 480, 720, 864]);
  expect(narratedShotPlan(beats, words, 36, [10, 10, 10, 5])).toBeUndefined();
});
