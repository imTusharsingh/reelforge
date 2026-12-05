import type { z } from "zod";
import { AssemblyInterrupted } from "../modules/orchestration/video-run.handlers.js";
import { json, type Run, type Scoped } from "../modules/runs/runs.types.js";
import type { RenderClaimScope } from "./run-render-claim.js";
import { type claimSchema, stageInput } from "./render-task-journal.js";

export async function activeAssembly(
  db: Scoped,
  run: Run,
  stageId: string,
): Promise<{ id: string; input: z.infer<typeof stageInput> }> {
  if (run.state !== "ASSEMBLING" || run.pauseReason) throw new AssemblyInterrupted(null);
  const stage = await db.videoRunStep.findFirst({
    where: { id: stageId, runId: run.id, key: "ASSEMBLING", attempt: 1, state: "RUNNING" },
    select: { id: true, input: true, _count: { select: { renderTasks: true } } },
  });
  if (!stage) throw new AssemblyInterrupted(null);
  const input = stageInput.parse(stage.input);
  if (!input.standaloneRender && stage._count.renderTasks > 0) throw new AssemblyInterrupted(null);
  return { id: stage.id, input };
}

export async function currentClaim(
  db: Scoped,
  run: Run,
  scope: RenderClaimScope,
): Promise<{
  stage: Awaited<ReturnType<typeof activeAssembly>>;
  claim: z.infer<typeof claimSchema>;
}> {
  const stage = await activeAssembly(db, run, scope.stageId);
  const claim = stage.input.standaloneRender;
  if (
    !claim ||
    claim.consumed ||
    claim.attemptId !== scope.attemptId ||
    claim.inputChecksumSha256 !== scope.inputChecksumSha256
  )
    throw new AssemblyInterrupted(null);
  return { stage, claim };
}

export async function writeClaim(
  db: Scoped,
  stage: { id: string; input: z.infer<typeof stageInput> },
  claim: z.infer<typeof claimSchema>,
): Promise<void> {
  const changed = await db.videoRunStep.updateMany({
    where: { id: stage.id, state: "RUNNING", input: { equals: json(stage.input) } },
    data: { input: json({ ...stage.input, standaloneRender: claim }) },
  });
  if (!changed.count) throw new AssemblyInterrupted(null);
}

export async function hasAdmittedFargateRender(db: Scoped, runId: string): Promise<boolean> {
  const where = { runId, key: "ASSEMBLING", state: "RUNNING", attempt: 1 } as const;
  const stage = await db.videoRunStep.findFirst({ where, select: { input: true } });
  if (!stage) return false;
  const raw = stage.input;
  // An unknown claim or an existing ECS journal cannot select a local encode.
  if (
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    raw.standaloneRender &&
    typeof raw.standaloneRender === "object" &&
    "dispatch" in raw.standaloneRender
  )
    return true;
  return !!(await db.videoRunStep.findFirst({
    where: { ...where, renderTasks: { some: {} } },
    select: { id: true },
  }));
}
