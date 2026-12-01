"use client";

import { useCallback, useMemo, useState, type JSX } from "react";
import { Alert, Badge, Button, Card } from "../../../components/ui/primitives";
import { EmptyState, Skeleton } from "../../../components/ui/studio";
import { useResource } from "../../../components/ui/use-resource";
import { PageHeading } from "../../../components/ui/page-heading";
import { useActiveWorkspace } from "../../../components/studio-workspace-context";
import { StudioLink } from "../../../components/studio-link";
import { runClient } from "../../../features/timeline/client";
import { stateLabel } from "../../../features/timeline/view-model";
import { RunUsageMetrics, UsageMetric } from "../../../features/timeline/run-cost";

import { runUsageLoader, type RunUsageRow } from "../../../features/timeline/usage-page-data";

export default function UsagePage(): JSX.Element {
  const workspace = useActiveWorkspace();
  return <WorkspaceUsage key={workspace.id} workspaceId={workspace.id} />;
}

function WorkspaceUsage({ workspaceId }: { workspaceId: string }): JSX.Element {
  const [page, setPage] = useState(1);
  const load = useMemo(() => runUsageLoader(workspaceId, page), [workspaceId, page]);
  const { data, error, loading, retry } = useResource(load);
  return (
    <section className="rf-stack">
      <PageHeading label="01 / Production" title="Run usage">
        See what each Short has spent, what providers are holding, and what’s left to use.
      </PageHeading>
      <ChannelCaps workspaceId={workspaceId} />
      <section className="rf-stack" aria-labelledby="short-usage" aria-busy={loading || undefined}>
        <h2 id="short-usage">Spend by Short</h2>
        <p>
          Spent and held come from provider billing. Available is what ReelFurnace can still use
          after holds and any reshoot buffer.
        </p>
        {error && (
          <Alert tone="danger" title="Usage unavailable">
            {data
              ? "Couldn’t refresh Run usage. Showing the last loaded page."
              : "Run usage could not be loaded."}
            <div className="rf-action-row">
              <Button tone="secondary" loading={loading} onClick={retry}>
                Retry
              </Button>
            </div>
          </Alert>
        )}
        {!data && !error && <Skeleton label="Loading run usage…" />}
        {data?.total === 0 && (
          <EmptyState title="No usage to show">
            <p>Recorded spend appears here after your first run.</p>
          </EmptyState>
        )}
        {data?.runs.map((run) => (
          <UsageRun key={run.id} run={run} />
        ))}
        {data && (
          <UsagePager
            page={data.page}
            count={data.runs.length}
            size={data.pageSize}
            total={data.total}
            loading={loading}
            onChange={setPage}
          />
        )}
      </section>
    </section>
  );
}

function UsagePager({
  page,
  count,
  size,
  total,
  loading,
  onChange,
}: {
  page: number;
  count: number;
  size: number;
  total: number;
  loading: boolean;
  onChange: (page: number) => void;
}): JSX.Element | null {
  if (total <= size) return null;
  const start = (page - 1) * size;
  return (
    <nav className="rf-cluster" aria-label="Run usage pages">
      <Button tone="secondary" onClick={() => onChange(page - 1)} disabled={loading || page === 1}>
        Newer Shorts
      </Button>
      <span role="status">
        {start + 1}–{start + count} of {total}
      </span>
      <Button
        tone="secondary"
        onClick={() => onChange(page + 1)}
        disabled={loading || start + count >= total}
      >
        Older Shorts
      </Button>
    </nav>
  );
}

function ChannelCaps({ workspaceId }: { workspaceId: string }): JSX.Element | null {
  const load = useCallback(() => runClient.caps(workspaceId), [workspaceId]);
  const { data, error, loading, retry } = useResource(load);
  if (!error && !loading && data?.length === 0) return null;
  return (
    <section className="rf-stack" aria-labelledby="channel-limits">
      <h2 id="channel-limits">Channel limits</h2>
      {error && (
        <Alert tone="warning" title="Channel limits unavailable">
          <Button tone="secondary" loading={loading} onClick={retry}>
            Retry limits
          </Button>
        </Alert>
      )}
      {loading && !data && !error && <Skeleton label="Loading channel limits…" />}
      {data && (
        <div className="rf-ideas">
          {data.map((cap) => (
            <Card className="rf-stack" key={cap.channelId}>
              <h3>{cap.name}</h3>
              {"incompatibleCurrencies" in cap ? (
                <p>
                  Paid runs require USD budgets. This channel uses{" "}
                  {cap.incompatibleCurrencies.join(", ")}.
                </p>
              ) : (
                <dl className="rf-usage-metrics">
                  <UsageMetric label="Daily cap" value={cap.dailyLimitMinor} />
                  <UsageMetric label="Monthly cap" value={cap.monthlyLimitMinor} />
                </dl>
              )}
            </Card>
          ))}
        </div>
      )}
    </section>
  );
}

function UsageRun({ run }: { run: RunUsageRow }): JSX.Element {
  return (
    <Card className="rf-stack">
      <header className="rf-toolbar">
        <div>
          <h3>
            <StudioLink href={`/runs/${run.id}`}>{run.title || "Untitled Short"}</StudioLink>
          </h3>
          {!run.title && <small>Run {run.id.slice(0, 8)}</small>}
        </div>
        <Badge>{stateLabel(run.state)}</Badge>
      </header>
      {!run.billing && <p>Billing data unavailable.</p>}
      <RunUsageMetrics billing={run.billing} availableMinor={run.availableMinor} />
    </Card>
  );
}
