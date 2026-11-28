import { rollbackAdmission } from "../usage-budget/run-paid-admission.js";
import {
  ADMISSION_ORDERING,
  DISPATCHING,
  OUTCOME_UNKNOWN,
} from "../usage-budget/run-admission-state.js";
import { describe, expect, it, vi } from "vitest";
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { ProviderFailure, type MediaJobPort } from "@reelforge/ai-providers";
import { BudgetExhaustedError } from "../usage-budget/usage-budget.types.js";
import type { Context, Run, Step } from "../runs/runs.types.js";
import type { MediaAccess } from "./media-access.js";
import { MediaAccounts } from "./media-accounts.js";
import { MediaJobs } from "./media-jobs.js";
import type { StoragePort } from "../asset/storage/storage.port.js";
const context = { workspaceId: "workspace", userId: "owner", role: "OWNER" } as Context;
const run: Run = {
  channelBriefVersion: 1,
  schemaVersion: "1.0",
  channelId: "channel",
  channelBriefId: "brief",
  state: "ASSEMBLING",
  requestedAutonomy: "L2",
  effectiveAutonomy: "L2",
  idempotencyKey: "run",
  correlationId: "correlation",
  revision: 1,
  approvedShortsAtStart: 0,
  criticAgreementScore: null,
  pauseReason: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  id: "run",
  workspaceId: context.workspaceId,
  inputSnapshot: {
    brief: {
      budgetPolicy: {
        currency: "USD",
        targetMinor: 600,
        hardCapMinor: 800,
        dailyLimitMinor: 2000,
        monthlyLimitMinor: 18000,
      },
    },
  },
};
type Request = { id: string; errorCode: string; responseMetadata?: object };
function harness(): {
  state: {
    step: Step | null;
    reservedMinor: number;
    reservation: { id: string } | null;
    request: Request | null;
  };
  db: { usageReservation: { findMany: ReturnType<typeof vi.fn> } };
  paid: {
    reserve: ReturnType<typeof vi.fn>;
    finish: ReturnType<typeof vi.fn>;
    rollbackAdmission: ReturnType<typeof vi.fn>;
  };
  boundary: { check: ReturnType<typeof vi.fn> };
  accounts: MediaAccounts;
  port: MediaJobPort<object>;
  tick: () => ReturnType<MediaJobs["tick"]>;
} {
  const state = {
    step: null as Step | null,
    reservedMinor: 0,
    reservation: null as { id: string } | null,
    request: null as Request | null,
  };
  const steps = {
    aggregate: vi.fn(async () => ({ _sum: { costMinor: state.step?.costMinor ?? 0 } })),
    findFirst: vi.fn(async ({ where }: { where: { key?: unknown; state?: unknown } }) => {
      const step = state.step;
      if (typeof where.key === "string" && where.key !== step?.key) return null;
      if (typeof where.state === "string" && where.state !== step?.state) return null;
      return step;
    }),
    findFirstOrThrow: vi.fn(async () => {
      if (!state.step) throw new Error("Missing step");
      return state.step;
    }),
    findMany: vi.fn(async () =>
      state.step && state.step.state !== "CANCELLED" ? [state.step] : [],
    ),
    create: vi.fn(async ({ data }: { data: Step }) => {
      state.step = { ...data, id: "step", providerJobId: null };
      return state.step;
    }),
    updateMany: vi.fn(async ({ data }: { data: Partial<Step> }) => {
      state.step = { ...state.step!, ...data };
      return { count: 1 };
    }),
  };
  const db = {
    videoRunStep: steps,
    textAttemptEvidence: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
    },
    runEvent: { findMany: vi.fn().mockResolvedValue([]) },
    budgetEnvelope: {
      findFirst: vi.fn(async () => ({
        id: "budget",
        reservedMinor: state.reservedMinor,
        spentMinor: 0,
        baseEstimateMinor: 500,
        reshootReserveMinor: 100,
        hardCapMinor: 800,
        revision: 0,
      })),
      updateMany: vi.fn(async ({ data }: { data: { reservedMinor: number } }) => {
        state.reservedMinor = data.reservedMinor;
        return { count: 1 };
      }),
    },
    videoRun: { updateMany: vi.fn() },
    usageReservation: {
      findMany: vi.fn(async () =>
        state.reservation
          ? [
              {
                createdAt: new Date(),
                amountMinor: 4n,
                currency: "USD",
                ...state.reservation,
                idempotencyKey: `m08:${state.step?.idempotencyKey}`,
              },
            ]
          : [],
      ),
      update: vi.fn(),
    },
    providerRequest: {
      findMany: vi.fn(async () =>
        state.request ? [{ ...state.request, correlationId: state.step?.id }] : [],
      ),
      create: vi.fn(async ({ data }: { data: Request }) => {
        state.request = { ...data, id: "request" };
      }),
      update: vi.fn(async ({ data }: { data: Partial<Request> }) => {
        Object.assign(state.request!, data);
      }),
      updateMany: vi.fn(),
    },
  };
  const paid = {
    prepareReservation: vi.fn(),
    reserve: vi.fn(async () => {
      state.reservation = { id: "reservation" };
      state.request = {
        id: "request",
        errorCode: "PENDING",
        responseMetadata: { admissionOrdering: ADMISSION_ORDERING, dispatched: false },
      };
    }),
    finish: vi.fn(),
    rollbackAdmission: vi.fn((ctx: Context, step: Step, denied = false) =>
      rollbackAdmission(access.runs.store, { release: vi.fn() }, ctx, step, denied),
    ),
    recordJob: vi.fn(),
    jobReceipt: vi.fn().mockResolvedValue(null),
    dispatch: async (
      _context: unknown,
      _step: unknown,
      call: () => Promise<unknown>,
    ): Promise<unknown> => {
      state.request!.errorCode = DISPATCHING;
      return call();
    },
  };
  const boundary = { check: vi.fn() };
  const access = {
    gate: vi.fn(),
    paid,
    boundary,
    runs: {
      attachJob: async (_ctx: Context, step: Step, providerJobId: string): Promise<Step> => {
        state.step = { ...step, state: "WAITING_EXTERNAL", providerJobId };
        return state.step;
      },
      store: {
        db,
        scoped: (): typeof db => db,
        get: async (): Promise<Run> => run,
        mutate: async (
          _context: unknown,
          _runId: string,
          _event: string,
          work: (
            value: typeof db,
            current: Run,
            tx: typeof db,
          ) => Promise<{ value: unknown; payload: unknown }>,
        ): Promise<{ value: unknown; payload: unknown; event: { payload: unknown } }> => {
          const result = await work(db, run, db);
          return { ...result, event: { payload: result.payload } };
        },
      },
    },
  } as unknown as MediaAccess;
  const accounts = new MediaAccounts(access);
  const port: MediaJobPort<object> = {
    submit: vi.fn().mockResolvedValue({ providerJobId: "job" }),
    poll: vi.fn().mockResolvedValue("running"),
    fetch: vi.fn(),
  };
  const jobs = new MediaJobs(access, accounts, {} as StoragePort);
  const tick = (): ReturnType<MediaJobs["tick"]> =>
    jobs.tick(context, run, "music", port, {}, 4, "model", "v2");
  return { state, db, paid, boundary, accounts, port, tick };
}
describe("V5 media preflight with fake ledgers and providers", () => {
  it.each([
    new BudgetExhaustedError({
      budgetId: "budget",
      period: "DAY",
      limitMinor: 1,
      consumedMinor: 0,
      requestedMinor: 4,
      currency: "USD",
    }),
    new ServiceUnavailableException("Budget policy unavailable"),
  ])(
    "closes a proven denied reservation atomically without settling a nonexistent paid call: %s",
    async (error) => {
      const h = harness();
      h.paid.reserve.mockRejectedValue(error);
      await expect(h.tick()).rejects.toBe(error);
      expect(h.state.step?.state).toBe("CANCELLED");
      expect(h.state.reservedMinor).toBe(0);
      expect(h.paid.finish).not.toHaveBeenCalled();
      await expect(h.tick()).rejects.toThrow("MEDIA_NOT_DISPATCHED");
      expect(h.paid.reserve).toHaveBeenCalledOnce();
      expect(h.port.submit).not.toHaveBeenCalled();
      expect(h.db.usageReservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            workspaceId: context.workspaceId,
            idempotencyKey: { in: ["m08:run:media:music:1"] },
          },
        }),
      );
    },
  );
  it.each(["partial", "legacy"])(
    "holds budget and reconciles by key after an ambiguous %s ledger write, including retries",
    async (outcome) => {
      const h = harness();
      h.paid.reserve.mockImplementation(async () => {
        h.state.reservation = { id: "reservation" };
        if (outcome === "legacy") h.state.request = { id: "request", errorCode: "PENDING" };
        throw new Error("Reservation commit acknowledgement lost");
      });
      await expect(h.tick()).rejects.toThrow("RECONCILE_REQUIRED");
      expect(h.state.request?.errorCode).toBe(OUTCOME_UNKNOWN);
      expect(h.state.step?.state).toBe("RUNNING");
      expect(h.state.reservedMinor).toBe(4);
      await expect(h.tick()).rejects.toThrow("RECONCILE_REQUIRED");
      expect(h.state.step?.output).toMatchObject({
        reconciliationRequired: {
          idempotencyKey: "m08:run:media:music:1",
          reservationId: "reservation",
          requestId: "request",
        },
      });
      expect(h.paid.reserve).toHaveBeenCalledOnce();
      expect(h.paid.finish).not.toHaveBeenCalled();
      expect(h.port.submit).not.toHaveBeenCalled();
    },
  );
  it("does not refund a denial-looking error when a paid reservation already exists", async () => {
    const h = harness();
    h.paid.reserve.mockImplementation(async () => {
      h.state.reservation = { id: "reservation" };
      throw new ServiceUnavailableException("Budget policy unavailable");
    });
    await expect(h.tick()).rejects.toThrow("RECONCILE_REQUIRED");
    expect(h.state.reservedMinor).toBe(4);
    expect(h.paid.finish).not.toHaveBeenCalled();
    expect(h.port.submit).not.toHaveBeenCalled();
  });
  it("rolls back after a pre-dispatch boundary failure", async () => {
    const h = harness();
    h.boundary.check
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ConflictException("Emergency stop"));
    await expect(h.tick()).rejects.toThrow("Emergency stop");
    expect(h.paid.rollbackAdmission).toHaveBeenCalledExactlyOnceWith(
      context,
      expect.objectContaining({ id: "step" }),
    );
    expect(h.paid.finish).not.toHaveBeenCalled();
    expect(h.port.submit).not.toHaveBeenCalled();
  });
  it("retains held funds when settlement fails and recovers the tagged attempt on retry", async () => {
    const h = harness();
    h.boundary.check.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Stopped"));
    h.paid.rollbackAdmission.mockRejectedValueOnce(new Error("Settlement unavailable"));
    await expect(h.tick()).rejects.toThrow("Settlement unavailable");
    expect(h.state.reservedMinor).toBe(4);
    expect(h.state.step?.state).toBe("RUNNING");
    await expect(h.tick()).resolves.toBeNull();
    expect(h.paid.reserve).toHaveBeenCalledTimes(2);
    expect(h.port.submit).toHaveBeenCalledOnce();
  });
  it("never resubmits or refunds when a provider may have dispatched", async () => {
    const h = harness();
    vi.mocked(h.port.submit).mockRejectedValue(new ProviderFailure("OUTAGE", true));
    await expect(h.tick()).rejects.toBeInstanceOf(ProviderFailure);
    await expect(h.tick()).rejects.toThrow("RECONCILE_REQUIRED");
    expect(h.state.reservedMinor).toBe(4);
    expect(h.paid.finish).not.toHaveBeenCalled();
    expect(h.port.submit).toHaveBeenCalledOnce();
  });
  it("fails closed when ledger reconciliation is unavailable", async () => {
    const h = harness();
    h.paid.reserve.mockRejectedValue(new Error("Unknown outcome"));
    h.db.usageReservation.findMany.mockRejectedValue(new Error("Ledger unavailable"));
    await expect(h.tick()).rejects.toThrow("Ledger unavailable");
    expect(h.state.reservedMinor).toBe(4);
    expect(h.port.submit).not.toHaveBeenCalled();
    expect(h.paid.finish).not.toHaveBeenCalled();
  });
  it("prevents a replayed claim from reaching paid reservation", async () => {
    const h = harness();
    await h.accounts.begin(context, run, "media:music", {}, 4, "model");
    await expect(h.accounts.begin(context, run, "media:music", {}, 4, "model")).rejects.toThrow(
      "already claimed",
    );
    expect(h.state.reservedMinor).toBe(4);
    expect(h.paid.reserve).not.toHaveBeenCalled();
  });
});
