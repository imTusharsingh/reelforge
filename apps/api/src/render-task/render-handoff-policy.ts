/**
 * Pure publication/authorization decisions shared by the DB coordinator and
 * standalone writer. Atomicity comes from the journal CAS and storage
 * conditional create, never from a read made by this policy.
 */
type Handoff =
  | { event: "write"; slot: "empty" | "closed" | "published" }
  | { event: "arbitrate"; modernWriter: boolean; ownerDecision: boolean }
  | {
      event: "settle-owner-decision";
      adoptable: boolean;
      verifiedOriginal: boolean;
      safeDisposition: boolean;
    };
type Effect =
  | "encode"
  | "reject-writer"
  | "finish-published"
  | "close-if-empty"
  | "hold"
  | "adopt"
  | "admit-successor";

export function renderHandoffEffect(input: Handoff): Effect {
  switch (input.event) {
    case "write":
      if (input.slot === "closed") return "reject-writer";
      return input.slot === "published" ? "finish-published" : "encode";
    case "arbitrate":
      return input.modernWriter && input.ownerDecision ? "close-if-empty" : "hold";
    case "settle-owner-decision":
      if (input.adoptable && input.verifiedOriginal) return "adopt";
      return input.safeDisposition ? "admit-successor" : "hold";
  }
}
