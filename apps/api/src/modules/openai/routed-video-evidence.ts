import {
  ledgerUsd,
  secondsCost,
  type ClipArtifact,
  type SubmissionRefused,
  type VideoGenPort,
} from "@reelforge/ai-providers";
import type { Prisma } from "@reelforge/database";
import { ConflictException } from "@nestjs/common";
import { lockBooks } from "../usage-budget/text-admission-lock.js";
import { decimalToMinor, minorToNumber } from "../usage-budget/usage-budget.money.js";
import type { UsageBudgetService } from "../usage-budget/usage-budget.service.js";
import type { PaidCallReservation } from "../usage-budget/usage-budget.types.js";

export function hasDelivery(value: Prisma.JsonValue | Partial<ClipArtifact>): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    "objectKey" in value &&
    typeof value.objectKey === "string" &&
    !!value.objectKey &&
    "checksumSha256" in value &&
    typeof value.checksumSha256 === "string" &&
    !!value.checksumSha256
  );
}

export async function recordSubmissionRefusal(
  tx: Prisma.TransactionClient,
  budgets: Pick<UsageBudgetService, "commit">,
  {
    workspaceId,
    channelId,
    correlationId,
  }: {
    workspaceId: string;
    channelId: string | null;
    correlationId: string;
  },
  reservation: PaidCallReservation | null,
  port: VideoGenPort,
  refusal: SubmissionRefused,
): Promise<void> {
  const rate = port.capabilities().pricePerSecond["720p"];
  const seconds = refusal.billedSeconds;
  const actualCost =
    seconds !== null && rate !== null ? ledgerUsd(secondsCost(seconds, rate)) : null;
  await lockBooks(tx, { workspaceId, channelId });
  if (reservation)
    await budgets.commit(
      workspaceId,
      reservation.reservationId,
      actualCost === null
        ? reservation.estimateMinor
        : minorToNumber(decimalToMinor(actualCost, "USD")),
      tx,
    );
  await tx.providerRequest.update({
    where: { workspaceId_correlationId: { workspaceId, correlationId } },
    data: {
      status: "FAILED",
      errorCode: "REFUSED",
      actualCost,
      ...(actualCost !== null && { usage: { seconds } }),
      responseMetadata: {
        reservationId: reservation?.reservationId ?? null,
        estimateMinor: reservation?.estimateMinor ?? null,
        ...(refusal.providerJobId && { providerJobId: refusal.providerJobId }),
      },
    },
  });
}

/** Don't expose replay-safe evidence while the original admission still holds budget. */
export async function recordNonDispatch(
  tx: Prisma.TransactionClient,
  budgets: Pick<UsageBudgetService, "release">,
  scope: { workspaceId: string; channelId: string | null; correlationId: string },
  reservation: PaidCallReservation | null,
): Promise<void> {
  const { workspaceId, correlationId } = scope;
  await lockBooks(tx, scope);
  const recorded = await tx.providerRequest.updateMany({
    where: { workspaceId, correlationId, errorCode: "PENDING" },
    data: {
      errorCode: "NOT_DISPATCHED",
      actualCost: "0",
      responseMetadata: {
        reservationId: reservation?.reservationId ?? null,
        estimateMinor: reservation?.estimateMinor ?? null,
        dispatched: false,
        costKnown: true,
      },
    },
  });
  if (recorded.count !== 1) throw new ConflictException("Provider admission changed");
  if (reservation)
    await budgets.release(workspaceId, reservation.reservationId, "NOT_DISPATCHED", tx);
}
