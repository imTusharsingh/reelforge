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
    select: { id: true, input: true },
  });
  if (!stage) throw new AssemblyInterrupted(null);
  return { ...stage, input: stageInput.parse(stage.input) };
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
  const stage = await db.videoRunStep.findFirst({
    where: { runId, key: "ASSEMBLING", state: "RUNNING", attempt: 1 },
    select: { input: true },
  });
  return !!stageInput.safeParse(stage?.input).data?.standaloneRender?.dispatch;
}
