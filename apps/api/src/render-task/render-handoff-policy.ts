/**
 * Dependency-light table for the render handoff. Each row selects an allowed
 * effect, not a side effect: adapters recheck exact identity under their DB
 * lock or use the immutable storage CAS. A stale pure decision grants nothing.
 */
type Handoff =
  | { event: "admit"; verifiedWriter: boolean; spendAllowed: boolean }
  | { event: "dispatch"; exact: boolean; live: boolean; spendAllowed: boolean }
  | { event: "observe"; stopProven: boolean; verifiedOriginal: boolean }
  | { event: "write"; slot: "empty" | "closed" | "published" }
  | { event: "replay"; uniqueVerified: boolean; damagedControl: boolean }
  | { event: "adopt"; currentClaim: boolean; verifiedOriginal: boolean }
  | { event: "revoke"; interrupted: boolean }
  | { event: "retire"; stopProven: boolean; verifiedOriginal: boolean }
  | { event: "arbitrate"; modernWriter: boolean; ownerDecision: boolean }
  | {
      event: "settle-owner-decision";
      adoptable: boolean;
      verifiedOriginal: boolean;
      safeDisposition: boolean;
    }
  | { event: "historical-proof"; exact: boolean; independentlyCorroborated: boolean };

type Effect =
  | "admit"
  | "dispatch"
  | "hold"
  | "adopt"
  | "record-stop"
  | "reject-writer"
  | "finish-published"
  | "encode"
  | "revoke"
  | "retire"
  | "close-if-empty"
  | "admit-successor"
  | "record-proof";

export function renderHandoffEffect(input: Handoff): Effect {
  switch (input.event) {
    case "admit": // T1
      return input.verifiedWriter && input.spendAllowed ? "admit" : "hold";
    case "dispatch": // T2
      return input.exact && input.live && input.spendAllowed ? "dispatch" : "hold";
    case "observe": // T3
      if (input.verifiedOriginal) return "adopt";
      return input.stopProven ? "record-stop" : "hold";
    case "write": // T4
      if (input.slot === "closed") return "reject-writer";
      return input.slot === "published" ? "finish-published" : "encode";
    case "replay": // T5
      if (input.uniqueVerified) return "finish-published";
      return input.damagedControl ? "hold" : "encode";
    case "adopt": // T6
      return input.currentClaim && input.verifiedOriginal ? "adopt" : "hold";
    case "revoke": // T7
      return input.interrupted ? "revoke" : "hold";
    case "retire": // T8
      if (input.verifiedOriginal) return "adopt";
      return input.stopProven ? "retire" : "hold";
    case "arbitrate": // T9
      return input.modernWriter && input.ownerDecision ? "close-if-empty" : "hold";
    case "settle-owner-decision": // T10
      if (input.adoptable && input.verifiedOriginal) return "adopt";
      return input.safeDisposition ? "admit-successor" : "hold";
    case "historical-proof": // T11
      return input.exact && input.independentlyCorroborated ? "record-proof" : "hold";
  }
}
