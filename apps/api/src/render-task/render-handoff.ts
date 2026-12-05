import { renderHandoffEffect } from "./render-handoff-policy.js";
import {
  preservesRenderDuringFinancialHold,
  RENDER_RECONCILIATION_REQUIRED,
  RENDER_SHUTDOWN_CONFIRMED,
} from "../modules/runs/run-render-stage.js";
import type { Run, Transaction } from "../modules/runs/runs.types.js";
import { json } from "../modules/runs/runs.types.js";
import type { RenderClaimScope } from "./run-render-claim.js";
import { renderWriterForConfig } from "./fargate-render.js";
import { dispatchSchema, type RenderDispatch } from "./render-task-journal.js";

type Journal = Pick<Transaction, "runRenderTask" | "$executeRaw">;
type Adoption = { taskArn: string; adoptAfterExpiry: boolean; verifyBeforeReplacement: boolean };
type Decision = { actorId: string; decisionId: string };
type Event =
  | { type: "observe-stop"; taskArn: string; firstOnly?: boolean }
  | { type: "discover-arn"; taskArn: string; resetCleanup?: boolean }
  | { type: "attach-arn"; taskArn: string }
  | ({ type: "retire" } & Adoption)
  | ({ type: "adopt"; observedStop?: boolean } & Adoption)
  | ({ type: "grant"; taskArn: string | null; verifyBeforeReplacement: boolean } & Decision)
  | ({ type: "mark-closed" } & Decision)
  | ({ type: "park-replacement" } & Decision)
  | ({ type: "consume-grant"; adopt: boolean; verifyBeforeReplacement: boolean } & Decision)
  | { type: "park"; stoppedArn?: string }
  | { type: "block-cleanup"; taskArn: string | null }
  | { type: "prove-no-dispatch"; provedThrough: Date }
  | ({ type: "legacy-proof"; writesClosed: boolean } & Adoption);

type RenderIdentity = {
  workspaceId: string;
  runId: string;
  stageId: string;
  attemptId: string;
  inputChecksum: string;
};

export function renderTaskIdentity(scope: RenderClaimScope): RenderIdentity {
  const { workspaceId, runId, stageId, attemptId, inputChecksumSha256: inputChecksum } = scope;
  return { workspaceId, runId, stageId, attemptId, inputChecksum };
}

const stopped = { reapedAt: { not: null }, stopRequestedAt: { not: null } } as const;
const clearDecision = {
  replacementAuthorizedActorId: null,
  replacementDecisionId: null,
  replacementPublicationClosed: false,
} as const;

function decisionWhere({ actorId, decisionId }: Decision): {
  replacementAuthorizedActorId: string;
  replacementDecisionId: string;
} {
  return { replacementAuthorizedActorId: actorId, replacementDecisionId: decisionId };
}

function adoptionWhere({ taskArn, adoptAfterExpiry, verifyBeforeReplacement }: Adoption): Adoption {
  return { taskArn, adoptAfterExpiry, verifyBeforeReplacement };
}

/**
 * Journal transition table. Call with the run mutation lock for decisions, grants, retirement
 * and adoption; storage arbitration and ECS calls are never made from a transaction.
 * Cleanup observations and ARN attachment may arrive after revocation but cannot grant spend.
 */
export async function transitionRenderTask(
  tx: Journal,
  scope: RenderClaimScope,
  event: Event,
): Promise<boolean> {
  const identity = renderTaskIdentity(scope);
  switch (event.type) {
    case "observe-stop":
      return observeStop(tx, identity, event);
    case "discover-arn":
      return discoverArn(tx, identity, event);
    case "attach-arn":
      return attachArn(tx, identity, event);
    case "retire":
      return retire(tx, identity, event);
    case "adopt":
      return adopt(tx, identity, event);
    case "grant":
      return grant(tx, identity, event);
    case "mark-closed":
      return markClosed(tx, identity, event);
    case "park-replacement":
      return parkReplacement(tx, identity, event);
    case "consume-grant":
      return consumeGrant(tx, identity, event);
    case "park":
      return park(tx, identity, event);
    case "block-cleanup":
      return blockCleanup(tx, identity, event);
    case "prove-no-dispatch":
      return proveNoDispatch(tx, identity, event.provedThrough);
    case "legacy-proof":
      return legacyProof(tx, identity, event);
  }
}

async function observeStop(
  tx: Journal,
  where: RenderIdentity,
  event: Extract<Event, { type: "observe-stop" }>,
): Promise<boolean> {
  // T3: positive exact observation, never an unknown/missing ECS reply.
  const { attemptId, workspaceId, runId, stageId, inputChecksum } = where;
  return !!(await tx.$executeRaw`
        UPDATE run_render_tasks SET reaped_at = coalesce(reaped_at, statement_timestamp())
        WHERE attempt_id = ${attemptId}::uuid AND workspace_id = ${workspaceId}::uuid
          AND run_id = ${runId}::uuid AND stage_id = ${stageId}::uuid
          AND input_checksum = ${inputChecksum} AND task_arn = ${event.taskArn}
          AND stop_requested_at IS NOT NULL AND (NOT ${event.firstOnly ?? false} OR reaped_at IS NULL)
      `);
}

async function discoverArn(
  tx: Journal,
  where: RenderIdentity,
  event: Extract<Event, { type: "discover-arn" }>,
): Promise<boolean> {
  // T2/T3: bind exact discovered identity before stop.
  return !!(
    await tx.runRenderTask.updateMany({
      where: { ...where, taskArn: null, reapedAt: null, stopRequestedAt: { not: null } },
      data: {
        taskArn: event.taskArn,
        dispatchAuthorized: true,
        ...(event.resetCleanup && { cleanupBlockedAt: null, nextReapAt: null }),
      },
    })
  ).count;
}

async function attachArn(
  tx: Journal,
  where: RenderIdentity,
  event: Extract<Event, { type: "attach-arn" }>,
): Promise<boolean> {
  // T2: retain a late ACK solely for cleanup if authorization changed.
  return !!(
    await tx.runRenderTask.updateMany({
      where: {
        ...where,
        OR: [{ taskArn: null, reapedAt: null }, { taskArn: event.taskArn }],
      },
      data: { taskArn: event.taskArn, dispatchAuthorized: true },
    })
  ).count;
}

async function retire(
  tx: Journal,
  where: RenderIdentity,
  event: Extract<Event, { type: "retire" }>,
): Promise<boolean> {
  // T8: only retirement changes origin; never closes storage.
  const { attemptId, workspaceId, runId, stageId, inputChecksum } = where;
  return !!(await tx.$executeRaw`
        UPDATE run_render_tasks
        SET reaped_at = coalesce(reaped_at, statement_timestamp()),
            verify_before_replacement = adopt_after_expiry OR verify_before_replacement,
            adopt_after_expiry = false, replacement_authorized_actor_id = NULL,
            replacement_decision_id = NULL, replacement_publication_closed = false
        WHERE attempt_id = ${attemptId}::uuid AND workspace_id = ${workspaceId}::uuid
          AND run_id = ${runId}::uuid AND stage_id = ${stageId}::uuid
          AND input_checksum = ${inputChecksum} AND task_arn = ${event.taskArn}
          AND stop_requested_at IS NOT NULL AND adopt_after_expiry = ${event.adoptAfterExpiry}
          AND verify_before_replacement = ${event.verifyBeforeReplacement}
      `);
}

async function adopt(
  tx: Journal,
  where: RenderIdentity,
  event: Extract<Event, { type: "adopt" }>,
): Promise<boolean> {
  // T3/T6: verified output, never restore revoked adoption authority.
  if (
    renderHandoffEffect({
      event: "adopt",
      // The precise row/state is still guarded by the CAS below.
      currentClaim: event.adoptAfterExpiry || event.verifyBeforeReplacement,
      verifiedOriginal: true,
    }) !== "adopt"
  )
    return false;
  if (
    event.observedStop &&
    !(await observeStop(tx, where, { type: "observe-stop", taskArn: event.taskArn }))
  )
    return false;
  return !!(
    await tx.runRenderTask.updateMany({
      where: {
        ...where,
        ...stopped,
        ...adoptionWhere(event),
        replacementAuthorizedActorId: null,
      },
      data: { adoptAfterExpiry: true, verifyBeforeReplacement: false, ...clearDecision },
    })
  ).count;
}

async function grant(
  tx: Journal,
  where: RenderIdentity,
  event: Extract<Event, { type: "grant" }>,
): Promise<boolean> {
  // T9: DB intent precedes separate storage arbitration.
  return !!(
    await tx.runRenderTask.updateMany({
      where: {
        ...where,
        ...stopped,
        taskArn: event.taskArn,
        ...(event.taskArn === null && { legacyWritesClosed: true }),
        adoptAfterExpiry: false,
        verifyBeforeReplacement: event.verifyBeforeReplacement,
        replacementAuthorizedActorId: null,
      },
      data: {
        replacementAuthorizedActorId: event.actorId,
        replacementDecisionId: event.decisionId,
        replacementPublicationClosed: false,
      },
    })
  ).count;
}

async function markClosed(
  tx: Journal,
  where: RenderIdentity,
  event: Extract<Event, { type: "mark-closed" }>,
): Promise<boolean> {
  // T9: receipt of an exact conditional-close winner or verified legacy drain.
  const exact = { ...where, ...stopped, ...decisionWhere(event), adoptAfterExpiry: false };
  const row = await tx.runRenderTask.findFirst({
    where: exact,
    select: { launch: true, legacyWritesClosed: true },
  });
  const dispatch = dispatchSchema.safeParse(row?.launch);
  if (
    !dispatch.success ||
    (!row?.legacyWritesClosed && !renderWriterForConfig(dispatch.data.config))
  )
    return false;
  return !!(
    await tx.runRenderTask.updateMany({
      where: exact,
      data: { replacementPublicationClosed: true },
    })
  ).count;
}

async function parkReplacement(
  tx: Journal,
  where: RenderIdentity,
  event: Extract<Event, { type: "park-replacement" }>,
): Promise<boolean> {
  return !!(
    await tx.runRenderTask.updateMany({
      where: { ...where, ...stopped, ...decisionWhere(event), adoptAfterExpiry: false },
      data: clearDecision,
    })
  ).count;
}

async function consumeGrant(
  tx: Journal,
  where: RenderIdentity,
  event: Extract<Event, { type: "consume-grant" }>,
): Promise<boolean> {
  // T10: successor launch journal and grant consumption share one txn.
  if (event.adopt && !event.verifyBeforeReplacement) return false;
  return !!(
    await tx.runRenderTask.updateMany({
      where: {
        ...where,
        ...stopped,
        ...decisionWhere(event),
        adoptAfterExpiry: false,
        verifyBeforeReplacement: event.verifyBeforeReplacement,
        ...(!event.adopt && { replacementPublicationClosed: true }),
      },
      data: {
        ...clearDecision,
        adoptAfterExpiry: event.adopt,
        verifyBeforeReplacement: false,
      },
    })
  ).count;
}

async function park(
  tx: Journal,
  where: RenderIdentity,
  event: Extract<Event, { type: "park" }>,
): Promise<boolean> {
  // T3: coordinator parks independently of cleanup.
  const { attemptId, workspaceId, runId, stageId, inputChecksum } = where;
  const arn = event.stoppedArn ?? null;
  return !!(await tx.$executeRaw`
        UPDATE run_render_tasks
        SET reconciliation_blocked_at = coalesce(reconciliation_blocked_at, statement_timestamp()),
            reaped_at = CASE WHEN task_arn = ${arn}::text THEN coalesce(reaped_at, statement_timestamp()) ELSE reaped_at END,
            stop_requested_at = coalesce(stop_requested_at, statement_timestamp()), adopt_after_expiry = true
        WHERE attempt_id = ${attemptId}::uuid AND workspace_id = ${workspaceId}::uuid
          AND run_id = ${runId}::uuid AND stage_id = ${stageId}::uuid AND input_checksum = ${inputChecksum}
          AND (${arn}::text IS NULL OR task_arn = ${arn}::text)
          AND ((reaped_at IS NULL AND (stop_requested_at IS NULL OR adopt_after_expiry)) OR adopt_after_expiry)
      `);
}

async function blockCleanup(
  tx: Journal,
  where: RenderIdentity,
  event: Extract<Event, { type: "block-cleanup" }>,
): Promise<boolean> {
  return !!(
    await tx.runRenderTask.updateMany({
      where: {
        ...where,
        reapedAt: null,
        stopRequestedAt: { not: null },
        cleanupBlockedAt: null,
        taskArn: event.taskArn,
      },
      data: { cleanupBlockedAt: new Date() },
    })
  ).count;
}

async function proveNoDispatch(
  tx: Journal,
  where: RenderIdentity,
  provedThrough: Date,
): Promise<boolean> {
  return !!(
    await tx.runRenderTask.updateMany({
      where: {
        ...where,
        taskArn: null,
        reapedAt: null,
        stopRequestedAt: { not: null },
        reapAfter: { lte: provedThrough },
      },
      data: {
        reapedAt: provedThrough,
        adoptAfterExpiry: false,
        verifyBeforeReplacement: false,
        legacyWritesClosed: true,
        ...clearDecision,
      },
    })
  ).count;
}

async function legacyProof(
  tx: Journal,
  where: RenderIdentity,
  event: Extract<Event, { type: "legacy-proof" }>,
): Promise<boolean> {
  if (!(await observeStop(tx, where, { type: "observe-stop", taskArn: event.taskArn })))
    return false;
  return !!(
    await tx.runRenderTask.updateMany({
      where: { ...where, ...stopped, ...adoptionWhere(event) },
      data: {
        ...clearDecision,
        reconciliationBlockedAt: new Date(),
        ...(event.writesClosed && { legacyWritesClosed: true }),
      },
    })
  ).count;
}

/** T7: interrupted runs revoke any decision; ordinary reconciliation preserves adoption origin. */
export async function fenceInterruptedRender(
  tx: Transaction,
  run: Run,
  current: Pick<Run, "state" | "pauseReason">,
): Promise<void> {
  if (
    renderHandoffEffect({
      event: "revoke",
      interrupted:
        run.state === "ASSEMBLING" &&
        (current.state !== "ASSEMBLING" ||
          (!!current.pauseReason && !preservesRenderDuringFinancialHold(current.pauseReason))),
    }) !== "revoke"
  )
    return;
  const scope = { workspaceId: run.workspaceId, runId: run.id };
  await tx.runRenderTask.updateMany({
    where: { ...scope, replacementAuthorizedActorId: { not: null } },
    data: clearDecision,
  });
  if (
    (!current.pauseReason ||
      [RENDER_RECONCILIATION_REQUIRED, RENDER_SHUTDOWN_CONFIRMED].includes(current.pauseReason)) &&
    current.state !== "CANCELED" &&
    current.state !== "FAILED"
  )
    return;
  await tx.runRenderTask.updateMany({
    where: { ...scope, reapedAt: null, stopRequestedAt: null },
    data: { stopRequestedAt: new Date() },
  });
  await tx.runRenderTask.updateMany({
    where: { ...scope, OR: [{ adoptAfterExpiry: true }, { verifyBeforeReplacement: true }] },
    data: { adoptAfterExpiry: false, verifyBeforeReplacement: false },
  });
}

/** T1/T10: persist immutable launch before any network dispatch. */
export async function insertRenderAdmission(
  tx: Transaction,
  scope: RenderClaimScope,
  dispatch: RenderDispatch,
  windowMs: number,
): Promise<void> {
  const admittedAt = new Date(dispatch.admittedAt);
  await tx.runRenderTask.create({
    data: {
      ...renderTaskIdentity(scope),
      admittedAt,
      dispatchAuthorized: dispatch.dispatchAuthorityVersion === 1 ? false : null,
      launch: json(dispatch),
      reapAfter: new Date(admittedAt.getTime() + windowMs),
    },
  });
}

export { claimRenderCleanup, type CleanupTarget } from "./render-handoff-reaper.js";
