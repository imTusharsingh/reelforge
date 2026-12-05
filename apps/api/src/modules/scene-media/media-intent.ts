import { canRollback, readAdmission } from "../usage-budget/run-admission-state.js";
import type { Prisma } from "@reelforge/database";
import {
  json,
  type Context,
  type Run,
  type Scoped,
  type Step,
  type Transaction,
} from "../runs/runs.types.js";
import { appendTextEvidence } from "../usage-budget/text-attempt-store.js";
import { prepareTextData } from "../usage-budget/text-attempt-runtime.js";

type BudgetEnvelope = Prisma.BudgetEnvelopeGetPayload<object>;
export async function claimMediaIntent(
  db: Scoped,
  run: Run,
  previous: Step | null,
  reask: boolean,
  key: string,
  input: unknown,
  modelId: string,
  costMinor: number | null,
): Promise<Step> {
  const admission = {
    state: "RUNNING" as const,
    input: json({ spec: input, modelId }),
    startedAt: new Date(),
  };
  if (previous && reask)
    return db.videoRunStep.update({ where: { id: previous.id }, data: admission });
  const attempt = (previous?.attempt ?? 0) + 1;
  return db.videoRunStep.create({
    data: {
      ...admission,
      workspaceId: run.workspaceId,
      runId: run.id,
      key,
      attempt,
      costMinor,
      providerId: "gemini",
      idempotencyKey: `${run.id}:${key}:${attempt}`,
    },
  });
}

export async function prepareMediaIntent(
  tx: Transaction,
  db: Scoped,
  current: Run,
  step: Step,
  modelId: string,
  journal: boolean,
  budget: BudgetEnvelope | null,
  cost: number,
): Promise<void> {
  if (journal) {
    await appendTextEvidence(tx, step, {
      kind: "PREPARED",
      eventKey: "prepare",
      data: prepareTextData(current, step, modelId, cost),
    });
  } else if (budget)
    await db.budgetEnvelope.updateMany({
      where: { id: budget.id, revision: budget.revision },
      data: { reservedMinor: budget.reservedMinor + cost, revision: budget.revision + 1 },
    });
}

export async function canRetryMediaIntent(
  tx: Transaction,
  context: Context,
  previous: Step,
): Promise<boolean> {
  const admission = await readAdmission(tx, context, previous);
  return canRollback(admission) || admission.evidence === "released-nondispatch";
}
