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
): Promise<string | undefined> {
  const latest = await db.videoRunStep.findMany({
    where: { runId: run.id, key: rejectedKey ?? { startsWith: "shot-" } },
    orderBy: [{ key: "asc" }, { attempt: "desc" }],
    distinct: ["key"],
  });
  const candidates = latest.filter(rateLimitedShot);
  for (const claim of await readAdmissions(db, tx, run.workspaceId, candidates)) {
    const { step, request, reservation } = claim;
    if (
      claim.evidence !== "released-nondispatch" ||
      request?.errorCode !== "NOT_DISPATCHED" ||
      !request.actualCost?.isZero() ||
      reservation?.status !== "RELEASED" ||
      reservation.correlationId !== step.id ||
      (reservation.committedMinor ?? 0n) !== 0n
    )
      continue;
    const delay = backoff[step.attempt - 1];
    if (rejectedKey && delay === undefined) {
      await transitionLocked(db, run, "PAUSED_BUDGET", rateLimitReason);
      return;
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
    if (rejectedKey) return replacement.id;
  }
}
