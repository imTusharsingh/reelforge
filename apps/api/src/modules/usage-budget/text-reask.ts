import { z } from "zod";
import type { Step } from "../runs/runs.types.js";

export const ownerReaskCode = "OWNER_REQUESTED_TEXT_REASK";

export function supersededText(step: Step): boolean {
  return (
    step.state === "SKIPPED" &&
    step.key.startsWith("media:text:") &&
    z.object({ code: z.literal(ownerReaskCode) }).safeParse(step.error).success
  );
}

export function pendingTextReask(step: Step): boolean {
  return (
    step.state === "PENDING" &&
    step.key.startsWith("media:text:") &&
    z.object({ reaskOf: z.uuid() }).safeParse(step.output).success
  );
}

/** Closed markers the dispatch path may reopen once it verifies the journal's retry proof. */
export function abandonedMediaAttempt(step: Step): boolean {
  return (
    step.state === "CANCELLED" &&
    z.object({ closedBy: z.enum(["OPERATOR_ABANDONED", "NOT_DISPATCHED"]) }).safeParse(step.output)
      .success
  );
}

/** The planner must buy a call rather than replay this attempt's existing outcome. */
export function needsPlanningTextDispatch(step: Step | null): boolean {
  return !step || pendingTextReask(step) || abandonedMediaAttempt(step);
}
