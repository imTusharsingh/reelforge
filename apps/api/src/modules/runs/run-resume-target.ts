import { ConflictException } from "@nestjs/common";
import {
  ASSEMBLY_BUDGET_OVERRUN,
  RENDER_RECONCILIATION_REQUIRED,
  RENDER_WRITER_UPGRADE_REQUIRED,
} from "./run-render-stage.js";
import type { Run } from "./runs.types.js";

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
    current.state === "ASSEMBLING" &&
    (current.pauseReason === RENDER_RECONCILIATION_REQUIRED ||
      current.pauseReason === ASSEMBLY_BUDGET_OVERRUN ||
      current.pauseReason === RENDER_WRITER_UPGRADE_REQUIRED);
  if (clearedStop || resolved || abandoned || renderReady) return current.state;
  if (current.state === "NEEDS_HUMAN") return "GENERATING";
  throw new ConflictException("Run cannot resume");
}
