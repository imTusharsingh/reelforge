import { expect, it } from "vitest";
import { readNarrationFit } from "./fitted-narration.js";

const metadata = { checksum: "a".repeat(64), cutSeconds: 45, plannedSeconds: 45 };
const brief = { formatKey: "explainer", narratorVoice: { pace: 1 } };
const paceFit = { ...metadata, pace: 1.06, adjustedRequests: false };

it("distinguishes a missing fit from invalid saved data", () => {
  expect(readNarrationFit({}, { brief })).toBeUndefined();
  for (const narrationFit of [
    null,
    {},
    { ...paceFit, pace: "fast" },
    { ...paceFit, clipFrames: [1080] },
  ])
    expect(() => readNarrationFit({ narrationFit }, { brief })).toThrow(
      "Invalid saved narration fit",
    );
});

it("keeps legacy shot fits, including the original adjustedRequests default", () => {
  const legacy = { ...metadata, clipFrames: [240, 240, 240, 180, 180] };
  expect(readNarrationFit({ narrationFit: legacy }, {})).toEqual({
    ...legacy,
    adjustedRequests: false,
  });
});

it.each([
  { formatKey: "explainer", pinned: 1, pace: 1.8 },
  { formatKey: "explainer", pinned: 1.1, pace: 1.1 },
  { formatKey: "explainer", pinned: 1.1, pace: 1 },
  { formatKey: "explainer", pinned: 1.9, pace: 2.01 },
  { formatKey: "story", pinned: 1, pace: 1.06 },
])("rejects replay at $pace for a $formatKey pinned at $pinned", ({ formatKey, pinned, pace }) => {
  const snapshot = { brief: { formatKey, narratorVoice: { pace: pinned } } };
  expect(() => readNarrationFit({ narrationFit: { ...paceFit, pace } }, snapshot)).toThrow();
});

it.each([
  [1, 1.12],
  [1.9, 2],
])("accepts the verified cap for pinned pace %s", (pinned, pace) => {
  const record = { ...paceFit, pace };
  const snapshot = { brief: { ...brief, narratorVoice: { pace: pinned } } };
  expect(readNarrationFit({ narrationFit: record }, snapshot)).toEqual(record);
});
