import { ConflictException } from "@nestjs/common";
import { PackagingSchema, PublishingPackageSchema, type VideoRunState } from "@reelforge/contracts";
import type { Prisma } from "@reelforge/database";
import { ZodError } from "zod";
import type { Database } from "../identity/identity.types.js";
import { claimedRunCost, pinnedBudget } from "./run-envelope.js";
import { readLedgerRows } from "./usage-budget.ledger.js";
import { UsageTotals } from "./usage-budget.totals.js";

type UsageRow = {
  id: string;
  state: VideoRunState;
  title: string | null;
  availableMinor: number | null;
  billing: { committedMinor: number; reservedMinor: number } | null;
};
export type RunUsagePage = { page: number; pageSize: number; total: number; runs: UsageRow[] };
const pageSize = 8;

const selection = {
  id: true,
  state: true,
  inputSnapshot: true,
  steps: {
    select: {
      id: true,
      key: true,
      attempt: true,
      state: true,
      costMinor: true,
      output: true,
      error: true,
      providerId: true,
      providerJobId: true,
    },
    orderBy: { attempt: "desc" },
  },
} as const satisfies Prisma.VideoRunSelect;

type SelectedRun = Prisma.VideoRunGetPayload<{ select: typeof selection }>;

export async function readRunUsagePage(
  db: Database,
  workspaceId: string,
  now: Date,
  wantedPage: number,
): Promise<RunUsagePage> {
  // The ledger excludes costs covered by reservations. Use a single snapshot of both so a
  // reservation committing concurrently cannot hide a charge or make it appear twice.
  return db.$transaction(
    async (tx) => {
      const total = await tx.videoRun.count({ where: { workspaceId } });
      const page = Math.min(wantedPage, Math.max(1, Math.ceil(total / pageSize)));
      const runs = await tx.videoRun.findMany({
        where: { workspaceId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: selection,
      });
      const billing = await readBilling(tx, workspaceId, now, runs);
      return {
        page,
        pageSize,
        total,
        runs: runs.map((run) => summarize(run, billing.get(run.id))),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

async function readBilling(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  now: Date,
  runs: SelectedRun[],
): Promise<Map<string, UsageTotals>> {
  const totals = new Map(runs.map(({ id }) => [id, new UsageTotals(now)]));
  const stepRuns = new Map(
    runs.flatMap(({ id, steps }) => steps.map((step) => [step.id, id] as const)),
  );
  if (stepRuns.size === 0) return totals;

  const [ledger, reservations] = await Promise.all([
    readLedgerRows(tx, { workspaceId, now, videoRunIds: runs.map(({ id }) => id) }),
    tx.usageReservation.findMany({
      where: { workspaceId, correlationId: { in: [...stepRuns.keys()] } },
      select: {
        correlationId: true,
        currency: true,
        category: true,
        status: true,
        expiresAt: true,
        amountMinor: true,
        committedMinor: true,
      },
    }),
  ]);
  for (const row of ledger) {
    if (row.videoRunId) totals.get(row.videoRunId)?.addLedger(row);
  }
  for (const row of reservations) {
    const runId = row.correlationId && stepRuns.get(row.correlationId);
    if (runId) totals.get(runId)?.addReservation(row);
  }
  return totals;
}

function summarize(run: SelectedRun, totals: UsageTotals | undefined): UsageRow {
  const usd = totals?.view().currencies.find(({ currency }) => currency === "USD");
  return {
    id: run.id,
    state: run.state,
    title: packagingTitle(run.steps),
    availableMinor: availability(run),
    billing: usd ? { reservedMinor: usd.reservedMinor, committedMinor: usd.committedMinor } : null,
  };
}

function availability(run: SelectedRun): number | null {
  try {
    return Math.max(0, pinnedBudget(run).hardCapMinor - claimedRunCost(run.steps));
  } catch (error) {
    // Old or malformed run evidence should not hide valid billing for this or other runs.
    if (error instanceof ZodError || error instanceof ConflictException) return null;
    throw error;
  }
}

function packagingTitle(steps: SelectedRun["steps"]): string | null {
  for (const key of ["PACKAGING", "quality:packaging"]) {
    const output = steps.find((step) => step.key === key && step.state === "SUCCEEDED")?.output;
    if (!output || typeof output !== "object" || !("result" in output)) continue;
    const result = output.result;
    const published = PublishingPackageSchema.safeParse(result);
    if (published.success) return published.data.title;
    if (result && typeof result === "object" && "packaging" in result) {
      const packaged = PackagingSchema.safeParse(result.packaging);
      if (packaged.success) return packaged.data.title;
    }
  }
  return null;
}
