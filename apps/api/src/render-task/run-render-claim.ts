import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AssemblyInterrupted } from "../modules/orchestration/video-run.handlers.js";
import type { RunsStore } from "../modules/runs/runs.store.js";
import { json, type Context, type Run, type Scoped } from "../modules/runs/runs.types.js";
import { renderTaskChecksum, renderTaskSchema } from "./render-task.js";

type Task = z.infer<typeof renderTaskSchema>;
type TaskInputs = Omit<Task, "schemaVersion" | "workspaceId" | "runId" | "attemptId">;
export type RenderClaimScope = Pick<Task, "workspaceId" | "runId" | "attemptId"> & {
  stageId: string;
  inputChecksumSha256: string;
};

const claimSchema = z.strictObject({
  attemptId: z.uuid(),
  inputChecksumSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  consumed: z.boolean(),
});
const stageInput = z.object({ standaloneRender: claimSchema.optional() }).passthrough();

async function activeAssembly(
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

/**
 * Inputs must be prepared from the supplied run snapshot. A stale preparer
 * cannot replace a claim created under a newer revision.
 */
export async function claimAssemblyRender(
  store: Pick<RunsStore, "mutate">,
  context: Context,
  snapshot: Pick<Run, "id" | "revision">,
  stageId: string,
  inputs: TaskInputs,
): Promise<{ task: Task; scope: RenderClaimScope }> {
  const nextAttempt = randomUUID();
  const claimed = await store.mutate(
    context,
    snapshot.id,
    "render_task_claimed",
    async (db, run) => {
      if (run.revision !== snapshot.revision) throw new AssemblyInterrupted(0);
      const stage = await activeAssembly(db, run, stageId);
      const previous = stage.input.standaloneRender;
      if (previous?.consumed) throw new AssemblyInterrupted(null);
      const task = renderTaskSchema.parse({
        ...inputs,
        workspaceId: context.workspaceId,
        runId: snapshot.id,
        schemaVersion: 1,
        attemptId: previous?.attemptId ?? nextAttempt,
      });
      const reuse = previous?.inputChecksumSha256 === renderTaskChecksum(task);
      if (!reuse) task.attemptId = nextAttempt;
      const scope = {
        workspaceId: task.workspaceId,
        runId: task.runId,
        attemptId: task.attemptId,
        stageId,
        inputChecksumSha256: renderTaskChecksum(task),
      };
      if (!reuse)
        await writeClaim(db, stage, {
          attemptId: scope.attemptId,
          inputChecksumSha256: scope.inputChecksumSha256,
          consumed: false,
        });
      return { value: { task, scope }, payload: { replay: reuse }, stepId: stage.id };
    },
  );
  return claimed.value;
}

/**
 * Consume the claim in the same run transaction as artifact/state writes. The
 * callback must guard its current stage inputs before adopting the verified
 * staged media, and must only write through this transaction.
 */
export async function settleAssemblyRender<T>(
  store: Pick<RunsStore, "mutate">,
  context: Context,
  scope: RenderClaimScope,
  publish: (db: Scoped, current: Run) => Promise<T>,
): Promise<T> {
  if (context.workspaceId !== scope.workspaceId) throw new AssemblyInterrupted(null);
  const result = await store.mutate(
    context,
    scope.runId,
    "render_task_adopted",
    async (db, run) => {
      const stage = await activeAssembly(db, run, scope.stageId);
      const claim = stage.input.standaloneRender;
      if (
        !claim ||
        claim.consumed ||
        claim.attemptId !== scope.attemptId ||
        claim.inputChecksumSha256 !== scope.inputChecksumSha256
      )
        throw new AssemblyInterrupted(null);

      const value = await publish(db, run);
      await writeClaim(db, stage, { ...claim, consumed: true });
      return { value, payload: {}, stepId: stage.id };
    },
  );
  return result.value;
}

async function writeClaim(
  db: Scoped,
  stage: { id: string; input: z.infer<typeof stageInput> },
  claim: z.infer<typeof claimSchema>,
): Promise<void> {
  const updated = await db.videoRunStep.updateMany({
    where: { id: stage.id, state: "RUNNING" },
    data: { input: json({ ...stage.input, standaloneRender: claim }) },
  });
  if (updated.count !== 1) throw new AssemblyInterrupted(null);
}
