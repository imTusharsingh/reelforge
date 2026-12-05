import { hasAdmittedFargateRender } from "../../render-task/render-stage-claim.js";
import { acceptedAudio } from "../runs/run-audio.js";
import {
  ASSEMBLY_BUDGET_OVERRUN,
  isRenderStage,
  preserveAssemblyBudgetHold,
  RENDER_WRITER_UPGRADE_REQUIRED,
} from "../runs/run-render-stage.js";
import { z } from "zod";
import type { LocalAssemblyFailure } from "../composition/local-assembly-failure.js";
import type { RunsService } from "../runs/runs.service.js";
import type { Context, Run, Scoped } from "../runs/runs.types.js";

const attempts = z.object({ localRenderFailures: z.number().int().nonnegative() });
const retryDelays = [5000, 15000];

/**
 * Budget holds on a Fargate stage, and a writer deployment that cannot read retained
 * inputs, keep the paid inputs on the current stage; Resume re-checks the condition.
 */
async function heldOnStage(db: Scoped, current: Run, code: string): Promise<boolean> {
  if (current.state !== "ASSEMBLING") return false;
  if (code === RENDER_WRITER_UPGRADE_REQUIRED) return true;
  return (
    code === ASSEMBLY_BUDGET_OVERRUN &&
    (process.env.RENDER_EXECUTOR === "fargate" || (await hasAdmittedFargateRender(db, current.id)))
  );
}

export async function recordAssemblyFailure(
  runs: RunsService,
  context: Context,
  run: Run,
  failure: LocalAssemblyFailure,
): Promise<number | null> {
  const result = await runs.store.mutate(
    context,
    run.id,
    "assembly_local_failure",
    async (db, current) => {
      if (!isRenderStage(run.state) || current.state !== run.state || current.pauseReason)
        return { value: { delay: null, drain: false }, payload: { stale: true } };
      const step = await db.videoRunStep.findFirst({
        where: { runId: run.id, key: run.state, attempt: 1, state: "RUNNING" },
      });
      if (!step) return { value: { delay: null, drain: false }, payload: { stale: true } };
      if (await heldOnStage(db, current, failure.code)) {
        const hold = await preserveAssemblyBudgetHold(db, current.id, step.id, failure.code);
        const eventType =
          failure.code === RENDER_WRITER_UPGRADE_REQUIRED
            ? "assembly_local_failure"
            : hold.eventType;
        return { ...hold, eventType, value: { delay: null, drain: false } };
      }
      const prior = attempts.safeParse(step.error).data?.localRenderFailures ?? 0;
      const delay = failure.retryable ? (retryDelays[prior] ?? null) : null;
      const error = {
        code: delay === null && failure.retryable ? "LOCAL_RENDER_RETRIES_EXHAUSTED" : failure.code,
        message: failure.message,
        localRenderFailures: prior + 1,
      };
      await db.videoRunStep.updateMany({
        where: { id: step.id },
        data: {
          error,
          ...(delay === null ? { state: "FAILED", finishedAt: new Date() } : {}),
        },
      });
      if (delay === null)
        await db.videoRun.updateMany({ where: { id: run.id }, data: { pauseReason: error.code } });
      return {
        value: { delay, drain: delay === null },
        payload: { ...error, stage: run.state, retryInMs: delay },
        stepId: step.id,
      };
    },
  );
  await runs.events?.publish(result.event);
  if (!result.value.drain) return result.value.delay;
  return (await acceptedAudio(runs.store.scoped(context), runs.store.db, run)).length
    ? 12000
    : null;
}
