import { describe, expect, it } from "vitest";
import { renderHandoffEffect } from "./render-handoff-policy.js";

describe("render handoff effects", () => {
  it.each<{
    input: Parameters<typeof renderHandoffEffect>[0];
    effect: ReturnType<typeof renderHandoffEffect>;
  }>([
    { input: { event: "admit", verifiedWriter: false, spendAllowed: true }, effect: "hold" },
    { input: { event: "admit", verifiedWriter: true, spendAllowed: false }, effect: "hold" },
    { input: { event: "dispatch", exact: true, live: true, spendAllowed: false }, effect: "hold" },
    { input: { event: "dispatch", exact: false, live: true, spendAllowed: true }, effect: "hold" },
    { input: { event: "observe", stopProven: false, verifiedOriginal: false }, effect: "hold" },
    {
      input: { event: "observe", stopProven: true, verifiedOriginal: false },
      effect: "record-stop",
    },
    { input: { event: "write", slot: "closed" }, effect: "reject-writer" },
    {
      input: { event: "replay", uniqueVerified: true, damagedControl: true },
      effect: "finish-published",
    },
    { input: { event: "replay", uniqueVerified: false, damagedControl: true }, effect: "hold" },
    { input: { event: "adopt", currentClaim: false, verifiedOriginal: true }, effect: "hold" },
    { input: { event: "revoke", interrupted: true }, effect: "revoke" },
    { input: { event: "retire", stopProven: true, verifiedOriginal: true }, effect: "adopt" },
    { input: { event: "arbitrate", modernWriter: true, ownerDecision: false }, effect: "hold" },
    {
      input: {
        event: "settle-owner-decision",
        adoptable: true,
        verifiedOriginal: true,
        safeDisposition: true,
      },
      effect: "adopt",
    },
    {
      input: {
        event: "settle-owner-decision",
        adoptable: false,
        verifiedOriginal: false,
        safeDisposition: false,
      },
      effect: "hold",
    },
    {
      input: { event: "historical-proof", exact: true, independentlyCorroborated: false },
      effect: "hold",
    },
  ])("$input selects $effect", ({ input, effect }) => {
    expect(renderHandoffEffect(input)).toBe(effect);
  });
});
