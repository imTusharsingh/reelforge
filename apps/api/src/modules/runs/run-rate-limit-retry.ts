import { z } from "zod";
import { refusalRewrite } from "../orchestration/video-run.refusal.js";
import { readAdmissions } from "../usage-budget/run-admission-state.js";
import { transitionLocked } from "./runs.store.js";
import { json, type Run, type Scoped, type Step, type Transaction } from "./runs.types.js";

export const rateLimitReason = "PROVIDER_RATE_LIMIT";
const backoff = [5_000, 15_000] as const;
const rejection = z.object({
  code: z.literal(rateLimitReason),
  retryAfterMs: z.int().nonnegative().optional(),
});

export function rateLimitedShot(step: Step): boolean {
  return (
    step.key.startsWith("shot-") &&
    step.state === "FAILED" &&
    step.providerJobId === null &&
    step.costMinor === 0 &&
    rejection.safeParse(step.error).success
  );
}

export function rateLimitDelay(step: Step): number {
  const output = step.output;
  if (step.state !== "PENDING" || !output || typeof output !== "object" || !("retryAt" in output))
    return 0;
  return Math.max(0, z.int().nonnegative().parse(output.retryAt) - Date.now());
}

/** A new step owns a new reservation. Keep the rejected request and its released reservation. */
export async function retryRateLimitedShots(
  db: Scoped,
  tx: Transaction,
  run: Run,
  rejectedKey?: string,
): Promise<{ retryStepId?: string; unresolvedStepIds: string[] }> {
  const latest = await db.videoRunStep.findMany({
    where: { runId: run.id, key: rejectedKey ?? { startsWith: "shot-" } },
    orderBy: [{ key: "asc" }, { attempt: "desc" }],
    distinct: ["key"],
  });
  const admissions = await readAdmissions(db, tx, run.workspaceId, latest.filter(rateLimitedShot));
  const unresolvedStepIds = admissions
    .filter(
      ({ step, evidence, request, reservation }) =>
        evidence !== "released-nondispatch" ||
        request?.errorCode !== "NOT_DISPATCHED" ||
        !request.actualCost?.isZero() ||
        reservation?.status !== "RELEASED" ||
        reservation.correlationId !== step.id ||
        (reservation.committedMinor ?? 0n) !== 0n,
    )
    .map(({ step }) => step.id);
  if (unresolvedStepIds.length) return { unresolvedStepIds };
  for (const { step } of admissions) {
    const delay = backoff[step.attempt - 1];
    if (rejectedKey && delay === undefined) {
      await transitionLocked(db, run, "PAUSED_BUDGET", rateLimitReason);
      break;
    }
    const rewrite = refusalRewrite(step);
    const { retryAfterMs = 0 } = rejection.parse(step.error);
    const retryAt =
      (step.finishedAt ?? step.updatedAt).getTime() + Math.max(delay ?? backoff[1], retryAfterMs);
    await db.videoRunStep.updateMany({ where: { id: step.id }, data: { state: "SKIPPED" } });
    const replacement = await db.videoRunStep.create({
      select: { id: true },
      data: {
        workspaceId: run.workspaceId,
        runId: run.id,
        key: step.key,
        attempt: step.attempt + 1,
        idempotencyKey: `${step.id}:rate-limit`,
        input: json(step.input),
        output: { retryAt, ...(rewrite && { refusalRewrite: rewrite }) },
      },
    });
    if (rejectedKey) return { retryStepId: replacement.id, unresolvedStepIds };
  }
  return { unresolvedStepIds };
}

export async function preserveRateLimitPause(db: Scoped, run: Run): Promise<void> {
  await db.videoRun.updateMany({
    where: { id: run.id },
    data: {
      state: "PAUSED_BUDGET",
      pauseReason: rateLimitReason,
      ...(run.effectiveAutonomy === "L3" && { effectiveAutonomy: "L2" }),
    },
  });
}
