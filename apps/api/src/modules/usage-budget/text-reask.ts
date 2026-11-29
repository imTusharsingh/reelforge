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
