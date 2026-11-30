"use client";

import { useCallback, useState, type JSX } from "react";
import type { RunSummary } from "../../../../../packages/contracts/src/run-experience";
import { Alert, Badge, Button, Card } from "../../../components/ui/primitives";
import { EmptyState, Skeleton } from "../../../components/ui/studio";
import { useResource } from "../../../components/ui/use-resource";
import { PageHeading } from "../../../components/ui/page-heading";
import { useActiveWorkspace } from "../../../components/studio-workspace-context";
import { StudioLink } from "../../../components/studio-link";
import { runClient } from "../../../features/timeline/client";
import { runMetadata, stateLabel } from "../../../features/timeline/view-model";
import { RunCost, UsageMetric } from "../../../features/timeline/run-cost";

const pageSize = 8;

export default function UsagePage(): JSX.Element {
  const workspace = useActiveWorkspace();
  return <WorkspaceUsage key={workspace.id} workspaceId={workspace.id} />;
}

function WorkspaceUsage({ workspaceId }: { workspaceId: string }): JSX.Element {
  const load = useCallback(() => runClient.list(workspaceId), [workspaceId]);
  const { data: runs, error, loading, retry } = useResource(load);
  const [page, setPage] = useState(0);
  const lastPage = Math.max(0, Math.ceil((runs?.length ?? 0) / pageSize) - 1);
  const index = Math.min(lastPage, page);
  const start = index * pageSize;
  return (
    <section className="rf-stack">
      <PageHeading label="01 / Production" title="Run usage">
        See what each Short has spent, what providers are holding, and what’s left to use.
      </PageHeading>
      <ChannelCaps workspaceId={workspaceId} />
      <section className="rf-stack" aria-labelledby="short-usage">
        <h2 id="short-usage">Spend by Short</h2>
        <p>
          Spent and held come from provider billing. Available is what ReelForge can still use after
          holds and any reshoot buffer.
        </p>
        {error && (
          <Alert tone="danger" title="Usage unavailable">
            Run usage could not be loaded.
            <div className="rf-action-row">
              <Button tone="secondary" loading={loading} onClick={retry}>
                Retry
              </Button>
            </div>
          </Alert>
        )}
        {!runs && !error && <Skeleton label="Loading run usage…" />}
        {runs?.length === 0 && (
          <EmptyState title="No usage to show">
            <p>Recorded spend appears here after your first run.</p>
          </EmptyState>
        )}
        {runs?.slice(start, start + pageSize).map((run) => (
          <UsageRun key={run.id} run={run} workspaceId={workspaceId} />
        ))}
        {runs && lastPage > 0 && (
          <nav className="rf-cluster" aria-label="Run usage pages">
            <Button tone="secondary" onClick={() => setPage(index - 1)} disabled={index === 0}>
              Newer Shorts
            </Button>
            <span role="status">
              {start + 1}–{Math.min(start + pageSize, runs.length)} of {runs.length}
            </span>
            <Button
              tone="secondary"
              onClick={() => setPage(index + 1)}
              disabled={index === lastPage}
            >
              Older Shorts
            </Button>
          </nav>
        )}
      </section>
    </section>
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

function UsageRun({ run, workspaceId }: { run: RunSummary; workspaceId: string }): JSX.Element {
  const load = useCallback(() => runClient.detail(workspaceId, run.id), [workspaceId, run.id]);
  const { data, loading, error, retry } = useResource(load);
  const title = data && runMetadata(data)?.title;
  return (
    <Card className="rf-stack">
      <header className="rf-toolbar">
        <div>
          <h3>
            <StudioLink href={`/runs/${run.id}`}>
              {title || (loading ? "Loading Short…" : "Untitled Short")}
            </StudioLink>
          </h3>
          {!title && !loading && <small>Run {run.id.slice(0, 8)}</small>}
        </div>
        <Badge>{stateLabel(run.state)}</Badge>
      </header>
      {error && (
        <div className="rf-cluster" role="status">
          Short details unavailable.
          <Button tone="secondary" loading={loading} onClick={retry}>
            Retry details
          </Button>
        </div>
      )}
      <RunCost workspaceId={workspaceId} id={run.id} availableMinor={data?.remainingBudgetMinor} />
    </Card>
  );
}
