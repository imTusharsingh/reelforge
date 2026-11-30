"use client";

import { useCallback, type JSX } from "react";
import { Button } from "../../components/ui/primitives";
import { useResource } from "../../components/ui/use-resource";
import { runRequest } from "./client";
import { dollars } from "./view-model";

type Totals = { reservedMinor: number; committedMinor: number };

export function RunCost({
  workspaceId,
  id,
  revision,
}: {
  workspaceId: string;
  id: string;
  revision?: object;
}): JSX.Element {
  const load = useCallback(
    async () => ({
      cost: usdTotals(await runRequest(`workspaces/${workspaceId}/usage/runs/${id}`, workspaceId)),
    }),
    [workspaceId, id, revision],
  );
  const { data, error, loading, retry } = useResource(load);
  const cost = error ? null : data?.cost;
  return (
    <div className="rf-stack">
      {!data && !error ? (
        <p role="status" className="rf-loading-label">
          <span className="rf-spinner" aria-hidden="true" />
          Loading run costs…
        </p>
      ) : (
        !cost && (
          <div className="rf-cluster" role="status">
            <span>Billing data unavailable.</span>
            {error && (
              <Button tone="secondary" loading={loading} onClick={retry}>
                Retry billing
              </Button>
            )}
          </div>
        )
      )}
      <RunUsageMetrics billing={cost ?? null} availableMinor={null} />
    </div>
  );
}

export function RunUsageMetrics({
  billing,
  availableMinor,
}: {
  billing: Totals | null;
  availableMinor: number | null;
}): JSX.Element | null {
  if (!billing && availableMinor === null) return null;
  return (
    <dl className="rf-usage-metrics">
      {billing && (
        <>
          <UsageMetric label="Spent" value={billing.committedMinor} />
          <UsageMetric label="Held" value={billing.reservedMinor} />
        </>
      )}
      {availableMinor !== null && <UsageMetric label="Available" value={availableMinor} />}
    </dl>
  );
}

export function UsageMetric({ label, value }: { label: string; value: number }): JSX.Element {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{dollars(value)}</dd>
    </div>
  );
}

function usdTotals(data: unknown): Totals | null {
  if (typeof data !== "object" || data === null || !("totals" in data))
    throw new Error("Invalid run costs");
  const totals = data.totals;
  if (
    typeof totals !== "object" ||
    totals === null ||
    !("currencies" in totals) ||
    !Array.isArray(totals.currencies)
  )
    throw new Error("Invalid run cost currencies");
  for (const row of totals.currencies as unknown[]) {
    if (typeof row !== "object" || row === null || !("currency" in row) || row.currency !== "USD")
      continue;
    if (
      !("reservedMinor" in row) ||
      typeof row.reservedMinor !== "number" ||
      !Number.isSafeInteger(row.reservedMinor) ||
      !("committedMinor" in row) ||
      typeof row.committedMinor !== "number" ||
      !Number.isSafeInteger(row.committedMinor)
    )
      throw new Error("Invalid USD totals");
    return { reservedMinor: row.reservedMinor, committedMinor: row.committedMinor };
  }
  return null;
}
