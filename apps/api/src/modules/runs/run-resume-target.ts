import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { parkedRenderScope } from "../../render-task/run-render-claim.js";
import { InvalidRenderOutput } from "../../render-task/render-task-result.js";
import { RENDER_RECONCILIATION_REQUIRED } from "./run-render-stage.js";
import type { RunsService } from "./runs.service.js";
import type { Context, Run } from "./runs.types.js";

const resumableStoppedStages = [
  "PLANNING",
  "SCRIPTING",
  "SHOT_PLANNING",
  "GENERATING",
  "ASSEMBLING",
  "CRITIC",
  "AWAITING_APPROVAL",
];

export function resumeTarget(current: Run): Run["state"] {
  if (current.state === "PAUSED_BUDGET") return "GENERATING";
  const clearedStop =
    current.pauseReason === "EMERGENCY_STOP" && resumableStoppedStages.includes(current.state);
  const abandoned = current.pauseReason === "OPERATOR_ABANDONED";
  const resolved =
    current.pauseReason?.startsWith("RECONCILE_REQUIRED") &&
    ["SCRIPTING", "SHOT_PLANNING", "GENERATING", "ASSEMBLING", "CRITIC"].includes(current.state);
  const renderReady =
    current.state === "ASSEMBLING" && current.pauseReason === RENDER_RECONCILIATION_REQUIRED;
  if (clearedStop || resolved || abandoned || renderReady) return current.state;
  if (current.state === "NEEDS_HUMAN") return "GENERATING";
  throw new ConflictException("Run cannot resume");
}

export async function verifyParkedRender(
  runs: RunsService,
  context: Context,
  run: Run,
): Promise<void> {
  if (run.pauseReason !== RENDER_RECONCILIATION_REQUIRED) return;
  if (context.role !== "OWNER")
    throw new ForbiddenException("Workspace owner required to check the saved render");
  const scope = await parkedRenderScope(runs.store, context, run);
  if (!scope) throw new ConflictException("The original render is no longer available to adopt.");
  const available = await runs.artifacts.hasRenderCompletion(scope).catch((error: unknown) => {
    if (error instanceof InvalidRenderOutput)
      throw new ConflictException("The original render completion could not be verified.");
    throw new ServiceUnavailableException(
      "Couldn’t read the saved render. Check storage access and try again.",
    );
  });
  if (!available)
    throw new ConflictException(
      "No saved completion yet. Check the original task in ECS before checking again.",
    );
}
