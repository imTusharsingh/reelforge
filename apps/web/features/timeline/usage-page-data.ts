import {
  RunSummarySchema,
  type RunSummary,
} from "../../../../packages/contracts/src/run-experience";
import { runRequest } from "./client";

type Billing = { committedMinor: number; reservedMinor: number };
export type RunUsageRow = Pick<RunSummary, "id" | "state"> & {
  title: string | null;
  availableMinor: number | null;
  billing: Billing | null;
};
type UsagePage = { page: number; pageSize: number; total: number; runs: RunUsageRow[] };

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Invalid Run usage response");
  return value as Record<string, unknown>;
}

function integer(value: unknown, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum)
    throw new Error("Invalid Run usage value");
  return value;
}

function row(value: unknown): RunUsageRow {
  const { id, state, title, availableMinor, billing } = record(value);
  if (title !== null && typeof title !== "string") throw new Error("Invalid Run usage title");
  const amounts = billing === null ? null : record(billing);
  return {
    id: RunSummarySchema.shape.id.parse(id),
    state: RunSummarySchema.shape.state.parse(state),
    title,
    availableMinor: availableMinor === null ? null : integer(availableMinor),
    billing:
      amounts === null
        ? null
        : {
            committedMinor: integer(amounts.committedMinor, Number.MIN_SAFE_INTEGER),
            reservedMinor: integer(amounts.reservedMinor),
          },
  };
}

async function loadRunUsagePage(workspaceId: string, page: number): Promise<UsagePage> {
  const data = record(
    await runRequest(`workspaces/${workspaceId}/usage/runs?page=${page}`, workspaceId),
  );
  if (!Array.isArray(data.runs)) throw new Error("Invalid Run usage rows");
  return {
    page: integer(data.page, 1),
    pageSize: integer(data.pageSize, 1),
    total: integer(data.total),
    runs: data.runs.map(row),
  };
}

// Share only in-flight reads for the same mounted workspace/page, including an effect replay.
export function runUsageLoader(workspaceId: string, page: number): () => Promise<UsagePage> {
  let pending: Promise<UsagePage> | undefined;
  return () =>
    (pending ??= loadRunUsagePage(workspaceId, page).finally(() => {
      pending = undefined;
    }));
}
