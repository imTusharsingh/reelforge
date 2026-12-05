import { randomUUID } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Prisma } from "@reelforge/database";
import {
  EMERGENCY_STOP_PORT,
  EmergencyStopError,
  type EmergencyStopPort,
} from "../admin/emergency-stop.types.js";
import type { Database, WorkspaceContext } from "../identity/identity.types.js";
import {
  categorize,
  classifyCost,
  readLedgerRows,
  type LedgerReader,
  type LedgerRow,
} from "./usage-budget.ledger.js";
import { decimalToMinor, minorToNumber } from "./usage-budget.money.js";
import {
  isValidTimeZone,
  periodBounds,
  periodForLocalDate,
  type PeriodBounds,
} from "./usage-budget.time.js";
import { readRunUsagePage, type RunUsagePage } from "./run-usage-page.js";
import { UsageTotals, type UsageTotalsView } from "./usage-budget.totals.js";
import {
  BudgetExhaustedError,
  BudgetUnresolvableError,
  CATEGORIES_WITHOUT_LEDGER_SOURCE,
  COST_KIND_LABELS,
  DEFAULT_RESERVATION_TTL_MS,
  PaidCallNotDispatchedError,
  type CostKind,
  USAGE_CLOCK,
  type PaidCallReservation,
  type BudgetPeriodStatus,
  type BudgetStatusView,
  type ReservationView,
  type ReserveResult,
  type UsageCategoryValue,
  type UsagePeriod,
} from "./usage-budget.types.js";
import {
  parseActualMinor,
  parseAdjustment,
  parseReserve,
  parseUpsertBudget,
  parseUsageQuery,
} from "./usage-budget.validation.js";

import { budgetExposure } from "./usage-budget.exposure.js";
import { lockBooks } from "./text-admission-lock.js";
import { createChargeCredit } from "./text-attempt-credit.js";
import {
  admissionBudgets,
  applicableBudgetWhere,
  displayBudgets,
  WORKSPACE_SCOPE,
  type BudgetRecord,
} from "./effective-budgets.js";
import type { ChannelBrief } from "@reelforge/contracts";

type Tx = Prisma.TransactionClient;
type Client = Database | Tx;

type ReservationRecord = Readonly<{
  id: string;
  workspaceId: string;
  channelId: string | null;
  idempotencyKey: string;
  category: UsageCategoryValue;
  currency: string;
  amountMinor: bigint;
  committedMinor: bigint | null;
  status: "RESERVED" | "COMMITTED" | "RELEASED" | "EXPIRED";
  correlationId: string | null;
  workflowRunId: string | null;
  scriptId: string | null;
  expiresAt: Date;
  committedAt: Date | null;
  releasedAt: Date | null;
  releaseReason: string | null;
  createdAt: Date;
}>;

export type PolicyEvaluation = Readonly<{
  decision: "ALLOWED" | "BLOCKED" | "NOT_CONFIGURED";
  reason: string | null;
  budgets: BudgetStatusView[];
}>;

export type UsageSummaryView = Readonly<{
  workspaceId: string;
  channelId: string | null;
  period: UsagePeriod;
  periodKey: string;
  timezone: string;
  periodStart: string;
  periodEnd: string;
  totals: UsageTotalsView;
  categoriesWithoutLedgerSource: readonly UsageCategoryValue[];
  budgets: BudgetStatusView[];
}>;

export type ChannelUsageView = Readonly<{
  workspaceId: string;
  period: UsagePeriod;
  periodKey: string;
  timezone: string;
  periodStart: string;
  periodEnd: string;
  channels: Array<
    Readonly<{
      channelId: string | null;
      name: string | null;
      totals: UsageTotalsView;
      budget: BudgetStatusView | null;
    }>
  >;
}>;

type CostLineView = Readonly<{
  source: "LEDGER";
  providerRequestId: string;
  correlationId: string;
  category: UsageCategoryValue;
  providerId: string;
  capabilityId: string;
  costKind: CostKind;
  /** Plain label, e.g. "failed, charged at estimate". */
  costKindLabel: string;
  amountMinor: number | null;
  currency: string | null;
  workflowRunId: string | null;
  sceneMediaJobId: string | null;
  createdAt: string;
}>;

export type CostBreakdownView = Readonly<{
  videoRunId?: string;
  workspaceId: string;
  scriptId: string | null;
  workflowRunId: string | null;
  channelId: string | null;
  totals: UsageTotalsView;
  lines: CostLineView[];
  reservations: ReservationView[];
  workflowRunIds: string[];
  renderJobs: Array<
    Readonly<{ renderJobId: string; status: string; category: "RENDER"; costKind: "NOT_TRACKED" }>
  >;
  budgets: BudgetStatusView[];
}>;

export type AuditRecordView = Readonly<{
  id: string;
  action: string;
  actorUserId: string;
  reason: string;
  before: unknown;
  after: unknown;
  correlationId: string;
  budgetId: string | null;
  adjustmentId: string | null;
  createdAt: string;
}>;

/** Paid-call holds outlive slow provider calls; on expiry the ledger row counts again (no gap). */
const PAID_CALL_TTL_MS = 60 * 60 * 1000;

function isUniqueViolation(error: unknown): boolean {
  return (
    (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") ||
    (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2002")
  );
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function toBigIntOrNull(value: number | null | undefined): bigint | null {
  return value === null || value === undefined ? null : BigInt(value);
}

@Injectable()
export class UsageBudgetService {
  public constructor(
    @Inject("DATABASE") private readonly db: Database,
    @Inject(USAGE_CLOCK) private readonly clock: () => Date,
    // M19-T06: optional so positional test construction keeps working; bound in UsageBudgetModule.
    @Optional()
    @Inject(EMERGENCY_STOP_PORT)
    private readonly emergencyStop?: EmergencyStopPort,
  ) {}

  // ---------------------------------------------------------------- budgets (T02) and admin (T05)

  public async listBudgets(context: WorkspaceContext): Promise<BudgetStatusView[]> {
    const budgets = await this.db.usageBudget.findMany({
      where: { workspaceId: context.workspaceId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const now = this.clock();
    return displayBudgets(
      this.db,
      context.workspaceId,
      budgets,
      await this.statuses(this.db, budgets, now),
    );
  }

  /** OWNER only: create a budget or change its limits; writes one append-only audit record. */
  public async upsertBudget(context: WorkspaceContext, body: unknown): Promise<BudgetStatusView> {
    this.requireOwner(context);
    const input = parseUpsertBudget(body);
    const channelId = input.channelId ?? null;
    const channel =
      channelId === null ? null : await this.channel(this.db, context.workspaceId, channelId);
    const scopeKey = channelId ?? WORKSPACE_SCOPE;
    const correlationId = randomUUID();
    const now = this.clock();
    try {
      return await this.db.$transaction(async (tx) => {
        await lockBooks(tx, { workspaceId: context.workspaceId, channelId });
        const existing = await tx.usageBudget.findUnique({
          where: { workspaceId_scopeKey: { workspaceId: context.workspaceId, scopeKey } },
        });
        const timezone = channel?.timezone ?? input.timezone ?? existing?.timezone ?? "UTC";
        if (!isValidTimeZone(timezone))
          throw new BudgetUnresolvableError(
            "BUDGET_TIMEZONE_INVALID",
            `Invalid timezone ${timezone}`,
          );
        const limits = {
          dailyLimitMinor: toBigIntOrNull(input.dailyLimitMinor),
          monthlyLimitMinor: toBigIntOrNull(input.monthlyLimitMinor),
        };
        let budget: BudgetRecord;
        let before: Prisma.InputJsonValue | null = null;
        if (existing) {
          if (existing.currency !== input.currency)
            throw new ConflictException({
              code: "BUDGET_CURRENCY_IMMUTABLE",
              message: "A budget's currency cannot change; usage history is in that currency",
            });
          if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version)
            throw new ConflictException({
              code: "BUDGET_VERSION_CONFLICT",
              message: "Budget changed",
            });
          before = this.budgetSnapshot(existing);
          const updated = await tx.usageBudget.updateMany({
            where: { id: existing.id, workspaceId: context.workspaceId, version: existing.version },
            data: { ...limits, timezone, version: { increment: 1 } },
          });
          if (updated.count !== 1)
            throw new ConflictException({
              code: "BUDGET_VERSION_CONFLICT",
              message: "Budget changed",
            });
          budget = await tx.usageBudget.findUniqueOrThrow({ where: { id: existing.id } });
        } else {
          budget = await tx.usageBudget.create({
            data: {
              workspaceId: context.workspaceId,
              channelId,
              scopeKey,
              currency: input.currency,
              timezone,
              ...limits,
            },
          });
        }
        await tx.usageAuditRecord.create({
          data: {
            workspaceId: context.workspaceId,
            action: existing ? "LIMIT_CHANGED" : "BUDGET_CREATED",
            actorUserId: context.userId,
            reason: input.reason,
            ...(before === null ? {} : { before }),
            after: this.budgetSnapshot(budget),
            correlationId,
            budgetId: budget.id,
            createdAt: now,
          },
        });
        return this.budgetStatus(tx, budget, now);
      });
    } catch (error) {
      if (isUniqueViolation(error))
        throw new ConflictException({ code: "BUDGET_VERSION_CONFLICT", message: "Budget changed" });
      throw error;
    }
  }

  /** OWNER only: a credit or debit correction. Append-only adjustment plus audit record. */
  public async createAdjustment(
    context: WorkspaceContext,
    body: unknown,
  ): Promise<{ adjustmentId: string; correlationId: string; budgets: BudgetStatusView[] }> {
    this.requireOwner(context);
    const input = parseAdjustment(body);
    if (input.kind === "CREDIT") {
      if ("textAttemptId" in input && process.env.PAID_TEXT_V3_ENABLED !== "1")
        throw new ServiceUnavailableException("Linked text credits are disabled");
      const now = this.clock();
      return this.db.$transaction((tx) =>
        createChargeCredit(tx, context, input, now, {
          lock: async (channelId): Promise<BudgetRecord[]> => {
            const budgets = await this.applicableBudgets(tx, context.workspaceId, channelId);
            await this.lockBudgets(tx, context.workspaceId, budgets);
            return budgets;
          },
          statuses: (budgets): Promise<BudgetStatusView[]> => this.statuses(tx, budgets, now),
        }),
      );
    }
    const kind = input.kind === "BUDGET_CREDIT" ? "CREDIT" : input.kind;
    const channelId = input.channelId ?? null;
    if (channelId !== null) await this.channel(this.db, context.workspaceId, channelId);
    const correlationId = randomUUID();
    const now = this.clock();
    return this.db.$transaction(async (tx) => {
      const budgets = await this.applicableBudgets(tx, context.workspaceId, channelId);
      await this.lockBudgets(tx, context.workspaceId, budgets);
      const before = await this.statuses(tx, budgets, now);
      const adjustment = await tx.usageAdjustment.create({
        data: {
          workspaceId: context.workspaceId,
          channelId,
          kind,
          currency: input.currency,
          amountMinor: BigInt(input.amountMinor),
          reason: input.reason,
          actorUserId: context.userId,
          correlationId,
          createdAt: now,
        },
      });
      const after = await this.statuses(tx, budgets, now);
      await tx.usageAuditRecord.create({
        data: {
          workspaceId: context.workspaceId,
          action: kind,
          actorUserId: context.userId,
          reason: input.reason,
          before: { budgets: before } as unknown as Prisma.InputJsonValue,
          after: {
            adjustment: {
              id: adjustment.id,
              channelId,
              kind: input.kind,
              currency: input.currency,
              amountMinor: input.amountMinor,
            },
            budgets: after,
          } as unknown as Prisma.InputJsonValue,
          correlationId,
          adjustmentId: adjustment.id,
          createdAt: now,
        },
      });
      return { adjustmentId: adjustment.id, correlationId, budgets: after };
    });
  }

  public async listAudit(context: WorkspaceContext): Promise<AuditRecordView[]> {
    const records = await this.db.usageAuditRecord.findMany({
      where: { workspaceId: context.workspaceId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 200,
    });
    return records.map((record) => ({
      id: record.id,
      action: record.action,
      actorUserId: record.actorUserId,
      reason: record.reason,
      before: record.before,
      after: record.after,
      correlationId: record.correlationId,
      budgetId: record.budgetId,
      adjustmentId: record.adjustmentId,
      createdAt: record.createdAt.toISOString(),
    }));
  }

  // ------------------------------------------------- preflight reservations (T02) and hard stop (T03)

  /**
   * Preflight reservation for a paid call. Locks every applicable budget row (workspace, then
   * channel, in id order) so concurrent reservations serialize and can never jointly exceed a
   * limit. Idempotent per (workspaceId, idempotencyKey). Throws BudgetExhaustedError (hard stop)
   * and returns NOT_CONFIGURED (BUDGET_POLICY_UNAVAILABLE) when no budget applies.
   */
  public async reserve(
    workspaceId: string,
    body: unknown,
    transaction?: Tx,
    brief?: ChannelBrief["budgetPolicy"],
  ): Promise<ReserveResult> {
    const input = parseReserve(body);
    const channelId = input.channelId ?? null;
    const db = transaction ?? this.db;
    if (channelId !== null) await this.channel(db, workspaceId, channelId);
    const existing = await this.findReservationByKey(db, workspaceId, input.idempotencyKey);
    if (existing) return this.replay(db, existing, input);
    const reserve = async (tx: Tx): Promise<ReserveResult> => {
      // Serialize with first-time budget creation even when no budget rows exist yet.
      await lockBooks(tx, { workspaceId, channelId });
      const raced = await this.findReservationByKey(tx, workspaceId, input.idempotencyKey);
      if (raced) return this.replay(tx, raced, input);
      const budgets = await this.applicableBudgets(tx, workspaceId, channelId);
      if (budgets.length === 0)
        return { decision: "NOT_CONFIGURED", reason: "BUDGET_POLICY_UNAVAILABLE" } as const;
      const now = this.clock();
      await this.expireReservations(tx, now, workspaceId);
      for (const budget of admissionBudgets(budgets, brief))
        await this.checkRoom(tx, budget, now, input);
      const created = await tx.usageReservation.create({
        data: {
          workspaceId,
          channelId,
          idempotencyKey: input.idempotencyKey,
          category: input.category,
          currency: input.currency,
          amountMinor: BigInt(input.amountMinor),
          correlationId: input.correlationId ?? null,
          workflowRunId: input.workflowRunId ?? null,
          scriptId: input.scriptId ?? null,
          expiresAt: new Date(now.getTime() + (input.ttlMs ?? DEFAULT_RESERVATION_TTL_MS)),
          createdAt: now,
        },
      });
      const after = await this.statuses(tx, budgets, now);
      return {
        decision: "RESERVED",
        reservation: this.reservationView(created as ReservationRecord),
        budgets: after,
        replayed: false,
      } as const;
    };
    if (transaction) return reserve(transaction);
    try {
      return await this.db.$transaction(reserve);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const winner = await this.findReservationByKey(this.db, workspaceId, input.idempotencyKey);
      if (!winner)
        throw new ConflictException({
          code: "CORRELATION_ALREADY_RESERVED",
          message: "Another reservation already covers this correlation id",
        });
      return this.replay(this.db, winner, input);
    }
  }

  private async checkRoom(
    tx: Tx,
    budget: BudgetRecord,
    now: Date,
    input: { currency: string; amountMinor: number },
  ): Promise<void> {
    if (budget.currency !== input.currency)
      throw new BudgetUnresolvableError(
        "BUDGET_CURRENCY_MISMATCH",
        `Reservation currency ${input.currency} does not match budget currency ${budget.currency}`,
      );
    const status = await this.budgetStatus(tx, budget, now);
    if (status.unconvertedLedgerRows > 0)
      throw new BudgetUnresolvableError(
        "BUDGET_CURRENCY_MISMATCH",
        "Spend in another currency exists in this budget's scope; it cannot be compared without FX",
      );
    for (const period of status.periods)
      if (period.consumedMinor + input.amountMinor > period.limitMinor)
        throw new BudgetExhaustedError({
          budgetId: budget.id,
          period: period.period,
          limitMinor: period.limitMinor,
          consumedMinor: period.consumedMinor,
          requestedMinor: input.amountMinor,
          currency: budget.currency,
        });
  }

  /** Serialize a known liability increase with competing admissions, including an expired claim. */
  public async coverShotReceipt(
    tx: Tx,
    workspaceId: string,
    channelId: string,
    reservation: { id: string; amountMinor: bigint },
    cost: number,
    previousCommit?: bigint,
  ): Promise<void> {
    const liability = BigInt(parseActualMinor(cost));
    await this.lockBudgets(
      tx,
      workspaceId,
      await this.applicableBudgets(tx, workspaceId, channelId),
    );
    const raised = await tx.usageReservation.updateMany({
      where: {
        workspaceId,
        id: reservation.id,
        ...(previousCommit === undefined
          ? { status: { in: ["RESERVED", "EXPIRED"] } }
          : { status: "COMMITTED", committedMinor: previousCommit }),
      },
      data: {
        ...(previousCommit !== undefined && { committedMinor: liability }),
        amountMinor: liability > reservation.amountMinor ? liability : reservation.amountMinor,
      },
    });
    if (raised.count !== 1) throw new ConflictException("Billing reservation changed");
  }

  /** Commits the actual amount. Allowed from RESERVED or EXPIRED: real spend is never hidden. */
  public async commit(
    workspaceId: string,
    reservationId: string,
    actualMinorInput: unknown,
    transaction?: Prisma.TransactionClient,
  ): Promise<ReservationView> {
    const actualMinor = parseActualMinor(actualMinorInput);
    const now = this.clock();
    const commit = async (tx: Prisma.TransactionClient): Promise<ReservationView> => {
      const reservation = await this.lockReservation(tx, workspaceId, reservationId);
      if (reservation.status === "COMMITTED") {
        if (reservation.committedMinor === BigInt(actualMinor))
          return this.reservationView(reservation);
        throw new ConflictException({
          code: "RESERVATION_ALREADY_COMMITTED",
          message: "Reservation was already committed with a different amount",
        });
      }
      if (reservation.status === "RELEASED")
        throw new ConflictException({
          code: "RESERVATION_RELEASED",
          message: "A released reservation cannot be committed",
        });
      const updated = await tx.usageReservation.update({
        where: { id: reservation.id },
        data: { status: "COMMITTED", committedMinor: BigInt(actualMinor), committedAt: now },
      });
      return this.reservationView(updated as ReservationRecord);
    };
    return transaction ? commit(transaction) : this.db.$transaction(commit);
  }

  /** Releases an unused reservation. Idempotent; a committed reservation cannot be released. */
  public async release(
    workspaceId: string,
    reservationId: string,
    reason = "RELEASED_BY_CALLER",
    transaction?: Prisma.TransactionClient,
  ): Promise<ReservationView> {
    const now = this.clock();
    const release = async (tx: Prisma.TransactionClient): Promise<ReservationView> => {
      const reservation = await this.lockReservation(tx, workspaceId, reservationId);
      if (reservation.status === "RELEASED" || reservation.status === "EXPIRED")
        return this.reservationView(reservation);
      if (reservation.status === "COMMITTED")
        throw new ConflictException({
          code: "RESERVATION_ALREADY_COMMITTED",
          message: "A committed reservation cannot be released",
        });
      const updated = await tx.usageReservation.update({
        where: { id: reservation.id },
        data: { status: "RELEASED", releasedAt: now, releaseReason: reason.slice(0, 200) },
      });
      return this.reservationView(updated as ReservationRecord);
    };
    return transaction ? release(transaction) : this.db.$transaction(release);
  }

  /**
   * Expiry sweep: RESERVED reservations past expiresAt become EXPIRED. Expired reservations
   * already stop counting at their expiry instant, so a late sweep never over-blocks.
   */
  /**
   * M18 preflight for one M08 paid provider call (B1). Reserves the call's estimate with the
   * idempotency key `m08:<correlationId>` and the call's correlation id, so the M08 ledger row is
   * excluded while the reservation is live or committed (no double count). Callers must run this
   * BEFORE writing their M08 ledger row: a PENDING row with no reservation yet is counted at its
   * estimate, so writing it first would charge the call twice during its own preflight.
   *
   * Returns null when no budget applies (NOT_CONFIGURED: the manual-run rule lets the call
   * proceed; scheduled runs are already blocked at M16). Throws BudgetExhaustedError or
   * BudgetUnresolvableError (409) on a hard stop, a ConflictException (409) when the correlation id
   * was already reserved (replay), and PaidCallNotDispatchedError (503) if the preflight itself
   * fails. Every error thrown here means the provider must NOT be called.
   */
  public async reservePaidCall(
    input: Readonly<{
      workspaceId: string;
      channelId: string | null;
      correlationId: string;
      category: UsageCategoryValue;
      currency: string;
      estimate: number;
      ttlMs?: number;
    }>,
    transaction?: Tx,
  ): Promise<PaidCallReservation | null> {
    let result: ReserveResult;
    try {
      // M19-T06: an active emergency stop refuses every paid M08 call before any reservation or
      // ledger row exists (409 EMERGENCY_STOP), so the provider is never called.
      if (this.emergencyStop !== undefined) {
        const stop = await this.emergencyStop.check({
          workspaceId: input.workspaceId,
          channelId: input.channelId,
        });
        if (stop.stopped) throw new EmergencyStopError(stop, "the paid provider call");
      }
      const currency = input.currency.trim().toUpperCase();
      result = await this.reserve(
        input.workspaceId,
        {
          channelId: input.channelId,
          idempotencyKey: `m08:${input.correlationId}`,
          category: input.category,
          currency,
          amountMinor: minorToNumber(decimalToMinor(input.estimate, currency)),
          ttlMs: input.ttlMs ?? PAID_CALL_TTL_MS,
          correlationId: input.correlationId,
        },
        transaction,
      );
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      throw new PaidCallNotDispatchedError(
        `Budget preflight failed; the provider was not called: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
      );
    }
    if (result.decision === "NOT_CONFIGURED") return null;
    if (result.replayed)
      throw new ConflictException({
        code: "PAID_CALL_REPLAYED",
        message: `Paid call ${input.correlationId} already holds a reservation; not dispatched again`,
      });
    return {
      workspaceId: input.workspaceId,
      reservationId: result.reservation.id,
      currency: result.reservation.currency,
      estimateMinor: result.reservation.amountMinor,
    };
  }

  /**
   * Finishes a paid-call reservation. Dispatched calls are committed at the actual cost when it is
   * known in the reservation currency, otherwise at the estimate (fail closed). Only a call that was
   * provably never dispatched is released. Never throws: if this write fails, the reservation
   * expires and the M08 ledger row (charged at its estimate) counts again, so nothing is lost.
   */
  public async finishPaidCall(
    reservation: PaidCallReservation | null,
    outcome: Readonly<{
      dispatched: boolean;
      actualCost: number | null;
      actualCurrency?: string | null;
    }>,
  ): Promise<void> {
    if (reservation === null) return;
    try {
      if (!outcome.dispatched) {
        await this.release(reservation.workspaceId, reservation.reservationId, "NOT_DISPATCHED");
        return;
      }
      const currency = (outcome.actualCurrency ?? reservation.currency).trim().toUpperCase();
      const amount =
        outcome.actualCost !== null && currency === reservation.currency
          ? minorToNumber(decimalToMinor(outcome.actualCost, currency))
          : reservation.estimateMinor;
      await this.commit(reservation.workspaceId, reservation.reservationId, amount);
    } catch (error) {
      console.error(
        `[usage-budget] could not finish paid-call reservation ${reservation.reservationId}; it will expire`,
        error,
      );
    }
  }

  public async sweepExpiredReservations(
    now: Date = this.clock(),
    workspaceId?: string,
  ): Promise<number> {
    return this.expireReservations(this.db, now, workspaceId);
  }

  // --------------------------------------------------------------------- policy adapter (T03 / M16)

  public async evaluatePolicy(
    workspaceId: string,
    channelId: string | null,
  ): Promise<PolicyEvaluation> {
    const budgets = await this.applicableBudgets(this.db, workspaceId, channelId);
    if (budgets.length === 0)
      return { decision: "NOT_CONFIGURED", reason: "BUDGET_POLICY_UNAVAILABLE", budgets: [] };
    const now = this.clock();
    const statuses: BudgetStatusView[] = [];
    for (const budget of budgets) {
      let status: BudgetStatusView;
      try {
        status = await this.budgetStatus(this.db, budget, now);
      } catch (error) {
        if (error instanceof BudgetUnresolvableError)
          return { decision: "BLOCKED", reason: error.code, budgets: statuses };
        throw error;
      }
      statuses.push(status);
      if (status.unconvertedLedgerRows > 0)
        return { decision: "BLOCKED", reason: "BUDGET_CURRENCY_MISMATCH", budgets: statuses };
      if (status.periods.some((period) => period.exhausted))
        return { decision: "BLOCKED", reason: "BUDGET_EXHAUSTED", budgets: statuses };
    }
    return { decision: "ALLOWED", reason: null, budgets: statuses };
  }

  // -------------------------------------------------------------------------- dashboard views (T04)

  public async usageSummary(
    context: WorkspaceContext,
    rawQuery: unknown,
  ): Promise<UsageSummaryView> {
    const query = parseUsageQuery(rawQuery);
    const channelId = query.channelId ?? null;
    const channel =
      channelId === null ? null : await this.channel(this.db, context.workspaceId, channelId);
    const now = this.clock();
    const timezone =
      query.timezone ?? channel?.timezone ?? (await this.workspaceTimezone(context.workspaceId));
    const bounds = this.bounds(query, timezone, now);
    const totals = new UsageTotals(now);
    for (const row of await this.ledger(this.db, {
      workspaceId: context.workspaceId,
      now,
      channelId,
      from: bounds.start,
      to: bounds.end,
    }))
      totals.addLedger(row);
    const scope = {
      workspaceId: context.workspaceId,
      createdAt: { gte: bounds.start, lt: bounds.end },
      ...(channelId === null ? {} : { channelId }),
    };
    for (const reservation of await this.db.usageReservation.findMany({ where: scope }))
      totals.addReservation(reservation);
    for (const adjustment of await this.db.usageAdjustment.findMany({
      where: { ...scope, textAttemptId: null, providerRequestId: null },
    }))
      totals.addAdjustment(adjustment);
    return {
      workspaceId: context.workspaceId,
      channelId,
      period: bounds.period,
      periodKey: bounds.key,
      timezone,
      periodStart: bounds.start.toISOString(),
      periodEnd: bounds.end.toISOString(),
      totals: totals.view(),
      categoriesWithoutLedgerSource: CATEGORIES_WITHOUT_LEDGER_SOURCE,
      budgets: await this.summaryBudgets(context, channelId, now),
    };
  }

  private async summaryBudgets(
    context: WorkspaceContext,
    channelId: string | null,
    now: Date,
  ): Promise<BudgetStatusView[]> {
    const budgets = await this.db.usageBudget.findMany({
      where: {
        workspaceId: context.workspaceId,
        ...(channelId && { OR: [{ channelId: null }, { channelId }] }),
      },
    });
    const statuses = await this.statuses(
      this.db,
      channelId ? budgets : budgets.filter((b) => !b.channelId),
      now,
    );
    return displayBudgets(this.db, context.workspaceId, budgets, statuses, channelId);
  }

  public async channelUsage(
    context: WorkspaceContext,
    rawQuery: unknown,
  ): Promise<ChannelUsageView> {
    const query = parseUsageQuery(rawQuery);
    if (query.channelId !== undefined)
      throw new BadRequestException("Use the summary endpoint for a single channel");
    const now = this.clock();
    const timezone = query.timezone ?? (await this.workspaceTimezone(context.workspaceId));
    const bounds = this.bounds(query, timezone, now);
    const channels = await this.db.channel.findMany({
      where: { workspaceId: context.workspaceId },
      select: { id: true, name: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const byChannel = new Map<string | null, UsageTotals>();
    const totalsFor = (id: string | null): UsageTotals => {
      let found = byChannel.get(id);
      if (!found) {
        found = new UsageTotals(now);
        byChannel.set(id, found);
      }
      return found;
    };
    for (const channel of channels) totalsFor(channel.id);
    for (const row of await this.ledger(this.db, {
      workspaceId: context.workspaceId,
      now,
      from: bounds.start,
      to: bounds.end,
    }))
      totalsFor(row.channelId).addLedger(row);
    const scope = {
      workspaceId: context.workspaceId,
      createdAt: { gte: bounds.start, lt: bounds.end },
    };
    for (const reservation of await this.db.usageReservation.findMany({ where: scope }))
      totalsFor(reservation.channelId).addReservation(reservation);
    for (const adjustment of await this.db.usageAdjustment.findMany({
      where: { ...scope, textAttemptId: null, providerRequestId: null },
    }))
      totalsFor(adjustment.channelId).addAdjustment(adjustment);
    const budgets = await this.db.usageBudget.findMany({
      where: { workspaceId: context.workspaceId, channelId: { not: null } },
    });
    const names = new Map(channels.map((channel) => [channel.id, channel.name]));
    const result: Array<ChannelUsageView["channels"][number]> = [];
    for (const [id, totals] of byChannel) {
      const budget = budgets.find((item) => item.channelId === id);
      result.push({
        channelId: id,
        name: id === null ? null : (names.get(id) ?? null),
        totals: totals.view(),
        budget: budget ? await this.budgetStatus(this.db, budget, now) : null,
      });
    }
    return {
      workspaceId: context.workspaceId,
      period: bounds.period,
      periodKey: bounds.key,
      timezone,
      periodStart: bounds.start.toISOString(),
      periodEnd: bounds.end.toISOString(),
      channels: result,
    };
  }

  /** Per-video cost breakdown. The script id is the video key (see the ledger join notes). */
  public async videoBreakdown(
    context: WorkspaceContext,
    scriptId: string,
  ): Promise<CostBreakdownView> {
    const script = await this.db.script.findFirst({
      where: { workspaceId: context.workspaceId, id: scriptId },
      select: { id: true, channelId: true },
    });
    if (!script) throw new NotFoundException("Script not found");
    const now = this.clock();
    const rows = await this.ledger(this.db, { workspaceId: context.workspaceId, now, scriptId });
    const reservations = await this.db.usageReservation.findMany({
      where: { workspaceId: context.workspaceId, scriptId },
      orderBy: { createdAt: "asc" },
    });
    const renderJobs = await this.db.renderJob.findMany({
      where: { workspaceId: context.workspaceId, sceneMediaJob: { scriptId } },
      select: { id: true, status: true },
      orderBy: { createdAt: "asc" },
    });
    return this.breakdown(context.workspaceId, now, {
      scriptId,
      workflowRunId: null,
      channelId: script.channelId,
      rows,
      reservations: reservations as ReservationRecord[],
      renderJobs,
    });
  }

  public async listRunUsage(context: WorkspaceContext, page: number): Promise<RunUsagePage> {
    return readRunUsagePage(this.db, context.workspaceId, this.clock(), page);
  }

  /** Per-job (M16 workflow run) cost breakdown. */
  public async runBreakdown(context: WorkspaceContext, runId: string): Promise<CostBreakdownView> {
    const run = await this.db.workflowRun.findFirst({
      where: { workspaceId: context.workspaceId, id: runId },
      select: { id: true, channelId: true },
    });
    if (!run) return this.videoRunBreakdown(context, runId);
    const now = this.clock();
    const rows = await this.ledger(this.db, {
      workspaceId: context.workspaceId,
      now,
      workflowRunId: runId,
    });
    const reservations = await this.db.usageReservation.findMany({
      where: { workspaceId: context.workspaceId, workflowRunId: runId },
      orderBy: { createdAt: "asc" },
    });
    return this.breakdown(context.workspaceId, now, {
      scriptId: null,
      workflowRunId: runId,
      channelId: run.channelId,
      rows,
      reservations: reservations as ReservationRecord[],
      renderJobs: [],
    });
  }

  private async videoRunBreakdown(
    context: WorkspaceContext,
    runId: string,
  ): Promise<CostBreakdownView> {
    const { workspaceId } = context;
    const run = await this.db.videoRun.findFirst({
      where: { workspaceId, id: runId },
      select: { channelId: true },
    });
    if (!run) throw new NotFoundException("Run not found");
    const now = this.clock();
    const steps = await this.db.videoRunStep.findMany({
      where: { workspaceId, runId },
      select: { id: true },
    });
    const [rows, reservations] = await Promise.all([
      this.ledger(this.db, { workspaceId, now, videoRunId: runId }),
      this.db.usageReservation.findMany({
        where: { workspaceId, correlationId: { in: steps.map((step) => step.id) } },
        orderBy: { createdAt: "asc" },
      }),
    ]);
    const result = await this.breakdown(workspaceId, now, {
      scriptId: null,
      workflowRunId: null,
      channelId: run.channelId,
      rows,
      reservations,
      renderJobs: [],
    });
    return { ...result, videoRunId: runId };
  }

  // ------------------------------------------------------------------------------------ internals

  private async breakdown(
    workspaceId: string,
    now: Date,
    input: Readonly<{
      scriptId: string | null;
      workflowRunId: string | null;
      channelId: string | null;
      rows: LedgerRow[];
      reservations: ReservationRecord[];
      renderJobs: Array<{ id: string; status: string }>;
    }>,
  ): Promise<CostBreakdownView> {
    const totals = new UsageTotals(now);
    const runIds = new Set<string>();
    const lines = input.rows.map((row): CostLineView => {
      totals.addLedger(row);
      if (row.workflowRunId !== null) runIds.add(row.workflowRunId);
      const cost = classifyCost(row);
      return {
        source: "LEDGER",
        providerRequestId: row.id,
        correlationId: row.correlationId,
        category: categorize(row),
        providerId: row.providerId,
        capabilityId: row.capabilityId,
        costKind: cost.kind,
        costKindLabel: COST_KIND_LABELS[cost.kind],
        amountMinor: cost.amountMinor === null ? null : minorToNumber(cost.amountMinor),
        currency: cost.currency,
        workflowRunId: row.workflowRunId,
        sceneMediaJobId: row.sceneMediaJobId,
        createdAt: row.createdAt.toISOString(),
      };
    });
    for (const reservation of input.reservations) {
      totals.addReservation(reservation);
      if (reservation.workflowRunId !== null) runIds.add(reservation.workflowRunId);
    }
    if (input.workflowRunId !== null) runIds.add(input.workflowRunId);
    const budgets = await this.applicableBudgets(this.db, workspaceId, input.channelId);
    return {
      workspaceId,
      scriptId: input.scriptId,
      workflowRunId: input.workflowRunId,
      channelId: input.channelId,
      totals: totals.view(),
      lines,
      reservations: input.reservations.map((reservation) => this.reservationView(reservation)),
      workflowRunIds: [...runIds].sort(),
      renderJobs: input.renderJobs.map((job) => ({
        renderJobId: job.id,
        status: job.status,
        category: "RENDER" as const,
        costKind: "NOT_TRACKED" as const,
      })),
      budgets: await this.statuses(this.db, budgets, now),
    };
  }

  private ledger(db: Client, filter: Parameters<typeof readLedgerRows>[1]): Promise<LedgerRow[]> {
    return readLedgerRows(db as unknown as LedgerReader, filter);
  }

  private bounds(
    query: Readonly<{ period: UsagePeriod; date?: string | undefined }>,
    timezone: string,
    now: Date,
  ): PeriodBounds {
    return query.date === undefined
      ? periodBounds(now, query.period, timezone)
      : periodForLocalDate(query.date, query.period, timezone);
  }

  private async workspaceTimezone(workspaceId: string): Promise<string> {
    const budget = await this.db.usageBudget.findUnique({
      where: { workspaceId_scopeKey: { workspaceId, scopeKey: WORKSPACE_SCOPE } },
      select: { timezone: true },
    });
    return budget?.timezone ?? "UTC";
  }

  private async channel(
    db: Client,
    workspaceId: string,
    channelId: string,
  ): Promise<{ id: string; timezone: string }> {
    const channel = await db.channel.findFirst({
      where: { workspaceId, id: channelId },
      select: { id: true, timezone: true },
    });
    if (!channel) throw new NotFoundException("Channel not found");
    return channel;
  }

  /** Workspace budget plus the channel budget (if any), ordered by id for deterministic locking. */
  private async applicableBudgets(
    db: Client,
    workspaceId: string,
    channelId: string | null,
  ): Promise<BudgetRecord[]> {
    return db.usageBudget.findMany({
      where: applicableBudgetWhere(workspaceId, channelId),
      orderBy: { id: "asc" },
    });
  }

  private async lockBudgets(
    tx: Tx,
    workspaceId: string,
    budgets: readonly BudgetRecord[],
  ): Promise<void> {
    await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId}::uuid FOR NO KEY UPDATE`;
    if (budgets.length === 0) return;
    const ids = budgets.map((budget) => budget.id).sort();
    await tx.$queryRaw`
      SELECT "id" FROM "usage_budgets"
      WHERE "workspace_id" = ${workspaceId}::uuid AND "id" = ANY(${ids}::uuid[])
      ORDER BY "id"
      FOR UPDATE`;
  }

  private async lockReservation(
    tx: Tx,
    workspaceId: string,
    id: string,
  ): Promise<ReservationRecord> {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id"::text AS "id" FROM "usage_reservations"
      WHERE "workspace_id" = ${workspaceId}::uuid AND "id" = ${id}::uuid
      FOR UPDATE`;
    if (locked.length === 0) throw new NotFoundException("Reservation not found");
    return (await tx.usageReservation.findUniqueOrThrow({ where: { id } })) as ReservationRecord;
  }

  private async expireReservations(db: Client, now: Date, workspaceId?: string): Promise<number> {
    const result = await db.usageReservation.updateMany({
      where: {
        status: "RESERVED",
        expiresAt: { lte: now },
        ...(workspaceId === undefined ? {} : { workspaceId }),
      },
      data: { status: "EXPIRED", releasedAt: now, releaseReason: "EXPIRED" },
    });
    return result.count;
  }

  private async findReservationByKey(
    db: Client,
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<ReservationRecord | null> {
    return (await db.usageReservation.findUnique({
      where: { workspaceId_idempotencyKey: { workspaceId, idempotencyKey } },
    })) as ReservationRecord | null;
  }

  private async replay(
    db: Client,
    existing: ReservationRecord,
    input: Readonly<{
      channelId?: string | null | undefined;
      category: UsageCategoryValue;
      currency: string;
      amountMinor: number;
      correlationId?: string | undefined;
      workflowRunId?: string | undefined;
      scriptId?: string | undefined;
    }>,
  ): Promise<ReserveResult> {
    if (
      existing.channelId !== (input.channelId ?? null) ||
      existing.category !== input.category ||
      existing.currency !== input.currency ||
      existing.amountMinor !== BigInt(input.amountMinor) ||
      existing.correlationId !== (input.correlationId ?? null) ||
      existing.workflowRunId !== (input.workflowRunId ?? null) ||
      existing.scriptId !== (input.scriptId ?? null)
    )
      throw new ConflictException({
        code: "IDEMPOTENCY_KEY_REUSED",
        message: "The idempotency key was used for a different reservation",
      });
    const budgets = await this.applicableBudgets(db, existing.workspaceId, existing.channelId);
    const now = this.clock();
    return {
      decision: "RESERVED",
      reservation: this.reservationView(existing),
      budgets: await this.statuses(db, budgets, now),
      replayed: true,
    };
  }

  /** Sequential on purpose: queries on one transaction connection must not overlap. */
  private async statuses(
    db: Client,
    budgets: readonly BudgetRecord[],
    now: Date,
  ): Promise<BudgetStatusView[]> {
    const result: BudgetStatusView[] = [];
    for (const budget of budgets) result.push(await this.budgetStatus(db, budget, now));
    return result;
  }

  /** Budget consumption for each configured period, in the budget's (or channel's) timezone. */
  private async budgetStatus(
    db: Client,
    budget: BudgetRecord,
    now: Date,
  ): Promise<BudgetStatusView> {
    let timezone = budget.timezone;
    if (budget.channelId !== null) {
      const channel = await db.channel.findFirst({
        where: { workspaceId: budget.workspaceId, id: budget.channelId },
        select: { timezone: true },
      });
      timezone = channel?.timezone ?? timezone;
    }
    if (!isValidTimeZone(timezone))
      throw new BudgetUnresolvableError("BUDGET_TIMEZONE_INVALID", `Invalid timezone ${timezone}`);
    const periods: BudgetPeriodStatus[] = [];
    let unconverted = 0;
    const limits: Array<[UsagePeriod, bigint | null]> = [
      ["DAY", budget.dailyLimitMinor],
      ["MONTH", budget.monthlyLimitMinor],
    ];
    for (const [period, limit] of limits) {
      if (limit === null) continue;
      const bounds = periodBounds(now, period, timezone);
      const consumption = await budgetExposure(db, budget, bounds, now);
      unconverted = Math.max(unconverted, consumption.unconverted);
      const remaining = limit - consumption.consumed;
      periods.push({
        period,
        periodStart: bounds.start.toISOString(),
        periodEnd: bounds.end.toISOString(),
        limitMinor: minorToNumber(limit),
        consumedMinor: minorToNumber(consumption.consumed),
        remainingMinor: minorToNumber(remaining > 0n ? remaining : 0n),
        exhausted: consumption.consumed >= limit,
      });
    }
    return {
      budgetId: budget.id,
      scope: budget.channelId === null ? "WORKSPACE" : "CHANNEL",
      channelId: budget.channelId,
      currency: budget.currency,
      timezone,
      version: budget.version,
      dailyLimitMinor:
        budget.dailyLimitMinor === null ? null : minorToNumber(budget.dailyLimitMinor),
      monthlyLimitMinor:
        budget.monthlyLimitMinor === null ? null : minorToNumber(budget.monthlyLimitMinor),
      periods,
      unconvertedLedgerRows: unconverted,
    };
  }

  private reservationView(reservation: ReservationRecord): ReservationView {
    return {
      id: reservation.id,
      workspaceId: reservation.workspaceId,
      channelId: reservation.channelId,
      idempotencyKey: reservation.idempotencyKey,
      category: reservation.category,
      currency: reservation.currency,
      amountMinor: minorToNumber(reservation.amountMinor),
      committedMinor:
        reservation.committedMinor === null ? null : minorToNumber(reservation.committedMinor),
      status: reservation.status,
      correlationId: reservation.correlationId,
      workflowRunId: reservation.workflowRunId,
      scriptId: reservation.scriptId,
      expiresAt: reservation.expiresAt.toISOString(),
      committedAt: iso(reservation.committedAt),
      releasedAt: iso(reservation.releasedAt),
      releaseReason: reservation.releaseReason,
      createdAt: reservation.createdAt.toISOString(),
    };
  }

  private budgetSnapshot(budget: BudgetRecord): Prisma.InputJsonValue {
    return {
      budgetId: budget.id,
      channelId: budget.channelId,
      currency: budget.currency,
      dailyLimitMinor:
        budget.dailyLimitMinor === null ? null : minorToNumber(budget.dailyLimitMinor),
      monthlyLimitMinor:
        budget.monthlyLimitMinor === null ? null : minorToNumber(budget.monthlyLimitMinor),
      timezone: budget.timezone,
      version: budget.version,
    };
  }

  private requireOwner(context: WorkspaceContext): void {
    if (context.role !== "OWNER")
      throw new ForbiddenException("Only a workspace OWNER can change budgets or adjust usage");
  }
}
