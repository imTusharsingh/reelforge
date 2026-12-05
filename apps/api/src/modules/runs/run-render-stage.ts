import { ConflictException } from "@nestjs/common";
import { z } from "zod";
import type { Run, Scoped } from "./runs.types.js";

export function isRenderStage(state: Run["state"]): state is "ASSEMBLING" | "CRITIC" {
  return state === "ASSEMBLING" || state === "CRITIC";
}

export async function hasOpenRenderStage(
  db: Scoped,
  current: Run,
  expected: Run["state"],
): Promise<boolean> {
  if (current.state !== expected || current.pauseReason || !isRenderStage(expected)) return false;
  return !!(await db.videoRunStep.findFirst({
    where: { runId: current.id, key: expected, attempt: 1, state: "RUNNING" },
    select: { id: true },
  }));
}

export function pendingRenderEdit(db: Scoped, runId: string): Promise<{ id: string } | null> {
  return db.videoRunStep.findFirst({
    where: { runId, key: "REEDIT", state: "PENDING" },
    select: { id: true },
  });
}

export async function canAdvancePastRender(
  db: Scoped,
  run: Run,
  next: Run["state"],
): Promise<boolean> {
  if (
    !(run.state === "ASSEMBLING" && next === "CRITIC") &&
    !(run.state === "CRITIC" && next === "AWAITING_APPROVAL")
  )
    return true;
  if (run.pauseReason || (run.state === "CRITIC" && (await pendingRenderEdit(db, run.id))))
    return false;
  return !!(await db.videoRunStep.findFirst({
    where: { runId: run.id, key: run.state, attempt: 1, state: "SUCCEEDED" },
    select: { id: true },
  }));
}

export const RENDER_SHUTDOWN_CONFIRMED = "RENDER_SHUTDOWN_CONFIRMED";
export const ASSEMBLY_BUDGET_OVERRUN = "ASSEMBLY_BUDGET_OVERRUN";
export const PENDING_RENDER_RECEIPT_HOLD_PREFIX =
  "RECONCILE_REQUIRED: pending receipt correction (";
export function preservesRenderDuringFinancialHold(reason: string | null): boolean {
  return (
    reason === ASSEMBLY_BUDGET_OVERRUN || !!reason?.startsWith(PENDING_RENDER_RECEIPT_HOLD_PREFIX)
  );
}
export const RENDER_RECONCILIATION_REQUIRED = "RENDER_RECONCILIATION_REQUIRED";
export const RENDER_WRITER_UPGRADE_REQUIRED = "RENDER_WRITER_UPGRADE_REQUIRED";
export const SAVED_CAPTION_PLAN_UNUSABLE = "SAVED_CAPTION_PLAN_UNUSABLE";
const terminalError = z.object({ code: z.string().min(1), message: z.string().optional() });

export async function terminalRenderFailure(
  db: Scoped,
  run: Run,
): Promise<z.infer<typeof terminalError> | undefined> {
  if (!isRenderStage(run.state)) return;
  const step = await db.videoRunStep.findFirst({
    where: {
      runId: run.id,
      key: run.state,
      state: "FAILED",
      OR: [
        { error: { path: ["code"], equals: SAVED_CAPTION_PLAN_UNUSABLE } },
        { error: { path: ["code"], equals: "PROVIDER_INVALID_AUDIO" } },
        { error: { path: ["localRenderFailures"], gt: 0 } },
      ],
    },
    select: { error: true },
  });
  return terminalError.safeParse(step?.error).data;
}

export async function assertAssemblyResumable(db: Scoped, run: Run): Promise<void> {
  const failure = await terminalRenderFailure(db, run);
  if (!failure) return;
  if (failure.code === SAVED_CAPTION_PLAN_UNUSABLE)
    throw new ConflictException(
      failure.message ?? "The saved plan cannot resume. Start a new Short.",
    );
  throw new ConflictException(
    "The local render cannot resume. Check the recorded assembly failure before making a new Short.",
  );
}

export async function preserveAssemblyBudgetHold(
  db: Scoped,
  runId: string,
  stepId: string,
  reason: string,
): Promise<{
  value: null;
  payload: { reason: string };
  stepId: string;
  eventType: string;
}> {
  await db.videoRun.updateMany({ where: { id: runId }, data: { pauseReason: reason } });
  return { value: null, payload: { reason }, stepId, eventType: "assembly_budget_hold" };
}
