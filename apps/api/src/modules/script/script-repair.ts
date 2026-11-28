import { InvalidCompletedText } from "@reelforge/ai-providers";
import { redactString } from "@reelforge/observability";
import { z } from "zod";
import type { Step } from "../runs/runs.types.js";

export const scriptwriterKey = "media:text:scriptwriter";
const validationFailure = z.object({
  code: z.literal("SCRIPT_VALIDATION"),
  message: z.string().min(1),
  rawOutputPreview: z.string().max(1024).optional(),
});
const repairSpec = z.object({ repairOf: z.uuid() });
export const isScriptRepair = (step: Step): boolean =>
  z.object({ spec: repairSpec }).safeParse(step.input).success;

export function failedScriptValidation(step: Step): z.infer<typeof validationFailure> | undefined {
  if (step.state !== "FAILED" || step.key !== scriptwriterKey) return;
  return validationFailure.safeParse(step.error).data;
}

export function repairMessage(step: Step): string | undefined {
  if (!isScriptRepair(step)) return failedScriptValidation(step)?.message;
}

export function authorizesScriptRepair(step: Step, spec: unknown): boolean {
  return !!repairMessage(step) && repairSpec.safeParse(spec).data?.repairOf === step.id;
}

export function validationMessage(error: unknown): string {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    if (issue)
      return redactString(`${issue.path.join(".") || "script"}: ${issue.message}`).slice(0, 512);
  }
  return error instanceof Error
    ? redactString(error.message).slice(0, 512)
    : "Invalid script output";
}

export class InvalidCompletedScript extends InvalidCompletedText {
  public constructor(
    completion: Pick<InvalidCompletedText, "usage" | "providerJobId">,
    dispatchKey: string,
    reason: string,
    rawOutput = "",
  ) {
    super(completion.providerJobId, completion.usage, dispatchKey, reason, rawOutput);
    this.message = this.validationError;
  }
}
