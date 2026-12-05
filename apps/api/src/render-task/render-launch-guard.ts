import { renderTaskIdentity, transitionRenderTask } from "./render-handoff.js";
import { AssemblyInterrupted } from "../modules/orchestration/video-run.handlers.js";
import { assertAssemblyDispatchBudget } from "../modules/composition/assembly-receipts.js";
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
import { assertRenderScopeNotStopped } from "../modules/admin/emergency-stop.service.js";
import type { RenderClaimScope } from "./run-render-claim.js";

type LaunchStore = Pick<RunsStore, "scoped" | "db">;

async function lockAuthorizedRun(
  store: LaunchStore,
  tx: Transaction,
  context: Context,
  scope: RenderClaimScope,
  dispatch: RenderDispatch,
): Promise<void> {
  await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM video_runs WHERE id = ${scope.runId}::uuid
      AND workspace_id = ${scope.workspaceId}::uuid FOR UPDATE
  `;
  if (!rows.length) throw new AssemblyInterrupted(null);
  const db = store.scoped(context, tx);
  const run = await db.videoRun.findFirstOrThrow({ where: { id: scope.runId } });
  const { claim } = await currentClaim(db, run, scope);
  const exact = sameRenderDispatch(claim.dispatch, dispatch);
  const saved = withJournalArn(dispatch, await assertLiveTask(tx, scope));
  await assertRenderScopeNotStopped(tx, run);
  const spendAllowed = await renderSpendAllowed(db, tx, run);
  if (
    renderHandoffEffect({
      event: "dispatch",
      exact,
      live: !claim.dispatch?.taskArn && !saved.taskArn,
      spendAllowed,
    }) !== "dispatch"
  )
    throw new AssemblyInterrupted(15_000);
}

/** Commit the possible-dispatch marker before the request; a crash must not recreate never-sent proof. */
export async function assertRenderLaunchAuthorized(
  store: LaunchStore,
  context: Context,
  scope: RenderClaimScope,
  dispatch: RenderDispatch,
): Promise<void> {
  if (context.workspaceId !== scope.workspaceId) throw new AssemblyInterrupted(null);
  await store.db.$transaction(async (tx) => {
    await lockAuthorizedRun(store, tx, context, scope, dispatch);
    const { count } = await tx.runRenderTask.updateMany({
      where: { ...renderTaskIdentity(scope), stopRequestedAt: null, reapedAt: null, taskArn: null },
      data: { dispatchAuthorized: true },
    });
    if (!count) throw new AssemblyInterrupted(15_000);
  });
}

/** A correction committed after the marker still wins if it precedes the actual locked send.
 * Keep the lock only for the bounded ECS RunTask exchange (never S3 or polling).
 * If the exchange or transaction dies, the already-committed marker survives.
 */
export async function sendAuthorizedRenderLaunch(
  store: LaunchStore,
  context: Context,
  scope: RenderClaimScope,
  dispatch: RenderDispatch,
  send: () => Promise<string>,
): Promise<string> {
  if (context.workspaceId !== scope.workspaceId) throw new AssemblyInterrupted(null);
  return store.db.$transaction(
    async (tx) => {
      await lockAuthorizedRun(store, tx, context, scope, dispatch);
      const marker = await tx.runRenderTask.findFirst({
        where: { ...renderTaskIdentity(scope), dispatchAuthorized: true },
        select: { attemptId: true },
      });
      if (!marker) throw new AssemblyInterrupted(15_000);
      const arn = await send();
      if (!(await transitionRenderTask(tx, scope, { type: "attach-arn", taskArn: arn })))
        throw new Error("Render launch identity changed");
      return arn;
    },
    { timeout: 15_000 },
  );
}

/** Only a new-protocol row that never acquired a permit may rotate without operator proof. */
async function retireUnusedExpiredRender(
  tx: Transaction,
  scope: RenderClaimScope,
): Promise<boolean> {
  const now = new Date();
  return !!(
    await tx.runRenderTask.updateMany({
      where: {
        ...renderTaskIdentity(scope),
        dispatchAuthorized: false,
        taskArn: null,
        reapedAt: null,
        reapAfter: { lte: now },
      },
      data: { reapedAt: now, stopRequestedAt: now },
    })
  ).count;
}

/**
 * The reaper finalizes a never-permitted row (no permit, no ARN) once a stop or pause
 * fences it. The permit update requires `reapedAt: null`, so that row can never send;
 * after the stop clears, the claim may rotate without operator proof or a grant.
 */
async function finalizedUnsentRender(tx: Transaction, scope: RenderClaimScope): Promise<boolean> {
  return !!(await tx.runRenderTask.findFirst({
    where: {
      ...renderTaskIdentity(scope),
      dispatchAuthorized: false,
      taskArn: null,
      reapedAt: { not: null },
      replacementAuthorizedActorId: null,
      replacementDecisionId: null,
    },
    select: { attemptId: true },
  }));
}

/** Rotate only a claim that provably never sent: expired before a permit, or finalized unsent. */
export async function retireUnsentRender(
  tx: Transaction,
  scope: RenderClaimScope,
): Promise<boolean> {
  return (await retireUnusedExpiredRender(tx, scope)) || finalizedUnsentRender(tx, scope);
}

export async function renderSpendAllowed(db: Scoped, tx: Transaction, run: Run): Promise<boolean> {
  await assertAssemblyDispatchBudget(db, run);
  return !(await unresolvedSubmissionHold(db, tx, run));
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
