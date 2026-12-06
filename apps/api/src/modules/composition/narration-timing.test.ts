import { describe, expect, it } from "vitest";
import { explainerCut } from "./narration-timing.js";

describe("shorter explainer edits", () => {
  it("turns 39.4 seconds of speech into a 42-second six-shot cut", () => {
    const cut = explainerCut(45, 40, 39.4);
    expect(cut).toBe(42);
  });

  it.each([
    [45, 40, 40, 42],
    [45, 39, 38.9, 41],
    [40, 42.2, 42, 44],
    [45, 46, 45.7, undefined],
    [45, 44, 44, 45],
    [45, 33, 32, 35],
    [45, 31, 30.9, undefined],
    [45, 44.5, 39.4, undefined],
    [30, 21, 20, undefined],
  ])(
    "does not trim audio or leave an excessive gap (%s, %s, %s)",
    (planned, audio, end, expected) => {
      expect(explainerCut(planned, audio, end)).toBe(expected);
    },
  );
});
