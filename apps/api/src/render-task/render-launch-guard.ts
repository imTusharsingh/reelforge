import { transitionRenderTask } from "./render-handoff.js";
import { AssemblyInterrupted } from "../modules/orchestration/video-run.handlers.js";
import { assertCurrentAssemblyCost } from "../modules/composition/assembly-receipts.js";
import { unresolvedSubmissionHold } from "../modules/runs/run-outcomes.js";
import type { RunsStore } from "../modules/runs/runs.store.js";
import type { Context, Run, Scoped, Transaction } from "../modules/runs/runs.types.js";
import { renderHandoffEffect } from "./render-handoff-policy.js";
import { currentClaim } from "./render-stage-claim.js";
import {
  assertLiveTask,
  sameRenderDispatch,
  withJournalArn,
  type RenderDispatch,
} from "./render-task-journal.js";
import type { RenderClaimScope } from "./run-render-claim.js";

/** T2: recheck the exact pinned admission after staging and immediately before each RunTask. */
export async function assertRenderLaunchAuthorized(
  store: Pick<RunsStore, "get" | "scoped" | "db">,
  context: Context,
  scope: RenderClaimScope,
  dispatch: RenderDispatch,
): Promise<void> {
  if (context.workspaceId !== scope.workspaceId) throw new AssemblyInterrupted(null);
  await store.db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM video_runs WHERE id = ${scope.runId}::uuid
        AND workspace_id = ${scope.workspaceId}::uuid FOR UPDATE
    `;
    if (!rows.length) throw new AssemblyInterrupted(null);
    const db = store.scoped(context, tx);
    const run = await db.videoRun.findFirstOrThrow({ where: { id: scope.runId } });
    const { claim } = await currentClaim(db, run, scope);
    // Existing legacy admissions retain their original plan and token; new
    // admission separately requires a verified modern writer.
    const exact = sameRenderDispatch(claim.dispatch, dispatch);
    const saved = withJournalArn(dispatch, await assertLiveTask(tx, scope));
    await assertCurrentAssemblyCost(db, run.id);
    if (
      renderHandoffEffect({
        event: "dispatch",
        exact,
        live: !claim.dispatch?.taskArn && !saved.taskArn,
        spendAllowed: !(await unresolvedSubmissionHold(db, tx, run)),
      }) !== "dispatch"
    )
      throw new AssemblyInterrupted(15_000);
  });
}

export async function assertRenderSpend(db: Scoped, tx: Transaction, run: Run): Promise<void> {
  await assertCurrentAssemblyCost(db, run.id);
  if (await unresolvedSubmissionHold(db, tx, run)) throw new AssemblyInterrupted(15_000);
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

export async function launchClaim(
  db: Scoped,
  run: Run,
  tx: Transaction,
  scope: RenderClaimScope,
): ReturnType<typeof currentClaim> {
  const grant = scope.replacement;
  if (!grant) return currentClaim(db, run, scope);
  const { stage } = await currentClaim(db, run, grant.original);
  if (
    grant.revision !== run.revision ||
    !(await transitionRenderTask(tx, grant.original, {
      type: "consume-grant",
      actorId: grant.actorId,
      decisionId: grant.decisionId,
      adopt: false,
      verifyBeforeReplacement: grant.verify,
    }))
  )
    throw new AssemblyInterrupted(0);
  return {
    stage,
    claim: {
      attemptId: scope.attemptId,
      inputChecksumSha256: scope.inputChecksumSha256,
      consumed: false,
    },
  };
}
