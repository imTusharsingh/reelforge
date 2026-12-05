"use client";

import { useState, type JSX } from "react";
import type { TimelineDetail } from "./client";
import { useActiveWorkspace } from "../../components/studio-workspace-context";
import { Alert, Badge, Button, Card } from "../../components/ui/primitives";
import { Skeleton } from "../../components/ui/studio";
import { useNotify } from "../../components/ui/notifications";
import { Tabs } from "../../components/ui/tabs";
import { AutonomyPanel } from "./autonomy-panel";
import { ProgressStream } from "./progress-stream";
import { Storyboard } from "./storyboard";
import { useRun } from "./use-run";
import { mayReuseNarration, SavedNarrationResume } from "./saved-narration-resume";
import { RunNextStep } from "./run-next-step";
import { RenderRecoveryAction } from "./render-recovery-action";
import { PublishingPackageRecheck } from "../publishing/publishing-package-recheck";
import { StudioLink } from "../../components/studio-link";
import { RunCost } from "./run-cost";
import { runRequest } from "./client";
import { PageHeading } from "../../components/ui/page-heading";
import {
  canSettleTerminalText,
  dollars,
  recoverableAssemblyBudgetHold,
  recoverableRenderWriterHold,
  runMetadata,
  runPauseLabel,
  runStateLabel,
} from "./view-model";
import { ApprovalPanel, CriticSummary } from "../approvals/approval-panel";

export function RunScreen({ id, review = false }: { id: string; review?: boolean }): JSX.Element {
  const workspace = useActiveWorkspace();
  return (
    <RunWorkspace
      key={`${workspace.id}:${id}`}
      id={id}
      workspaceId={workspace.id}
      editable={workspace.role !== "VIEWER"}
      review={review}
    />
  );
}

function RunWorkspace({
  id,
  workspaceId,
  editable,
  review,
}: {
  id: string;
  workspaceId: string;
  editable: boolean;
  review: boolean;
}): JSX.Element {
  const { detail, error, connection, refresh } = useRun(workspaceId, id);
  const controls = useRunActions(workspaceId, id, refresh);
  if (!detail)
    return error ? (
      <Alert tone="danger" title="Run unavailable">
        {error}{" "}
        <Button tone="secondary" onClick={refresh}>
          Retry
        </Button>
      </Alert>
    ) : (
      <Skeleton label="Loading run…" />
    );
  return (
    <RunContent
      detail={detail}
      workspaceId={workspaceId}
      editable={editable}
      review={review}
      connection={connection}
      error={error}
      refresh={refresh}
      controls={controls}
    />
  );
}

function useRunActions(
  workspaceId: string,
  id: string,
  refresh: () => void,
): {
  busy: boolean;
  action: (path: string, body?: object) => Promise<void>;
} {
  const notify = useNotify();
  const [busy, setBusy] = useState(false);
  const action = async (path: string, body: object = {}): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await runRequest(`runs/${id}/${path}`, workspaceId, body);
      notify({ tone: "success", title: path === "approve" ? "Stage approved." : "Run updated." });
      refresh();
    } catch (e) {
      notify({
        tone: "danger",
        title: "Run action failed",
        detail: e instanceof Error ? e.message : "Try again from the run controls.",
      });
    } finally {
      setBusy(false);
    }
  };
  return { busy, action };
}

type RunContentProps = {
  detail: TimelineDetail;
  workspaceId: string;
  editable: boolean;
  review: boolean;
  connection: string;
  error: string;
  refresh: () => void;
  controls: ReturnType<typeof useRunActions>;
};
function RunContent({
  detail,
  workspaceId,
  editable,
  review,
  connection,
  error,
  refresh,
  controls,
}: RunContentProps): JSX.Element {
  const { action, busy } = controls;
  const redo =
    editable && detail.run.state === "CRITIC" && !detail.run.pauseReason
      ? (ordinal: number, sourceStepId: string): void => {
          void action(`reshoot/${ordinal}?sourceStepId=${encodeURIComponent(sourceStepId)}`);
        }
      : undefined;
  const operatorControls = editable &&
    (!["LEARNING", "FAILED", "CANCELED"].includes(detail.run.state) ||
      detail.steps.some((step) => step.confirmTerminalText) ||
      mayReuseNarration(detail)) && <RunOperatorControls detail={detail} controls={controls} />;
  return (
    <section className="rf-stack">
      <RunHeading detail={detail} review={review} />
      <RunFeedback paused={runPauseLabel(detail)} error={error} retry={refresh} />
      <PublishingPackageRecheck {...{ run: detail.run, workspaceId, editable, refresh }} />
      {!review && (
        <RunNextStep
          detail={detail}
          editable={editable}
          busy={busy}
          approve={() => void action("approve")}
        />
      )}
      {!review && operatorControls}
      {review ? (
        <ApprovalPanel
          detail={detail}
          workspaceId={workspaceId}
          editable={editable}
          refresh={refresh}
        />
      ) : (
        <LiveRun
          detail={detail}
          connection={connection}
          workspaceId={workspaceId}
          editable={editable}
          refresh={refresh}
        />
      )}
      {review && operatorControls}
      <Storyboard detail={detail} onRedo={redo} busy={busy} />
    </section>
  );
}

function RunFeedback({
  paused,
  error,
  retry,
}: {
  paused: string;
  error: string;
  retry: () => void;
}): JSX.Element | null {
  const visible = Boolean(paused || error);
  return (
    <div className="rf-run-status-space" aria-hidden={!visible} tabIndex={visible ? 0 : undefined}>
      {visible && (
        <Alert tone={error ? "danger" : "warning"} title="Run status">
          {paused && <div>{paused}</div>}
          {error && (
            <div className="rf-action-row">
              <span>Couldn’t refresh the run. Showing the last loaded status.</span>
              <Button tone="secondary" onClick={retry}>
                Retry
              </Button>
            </div>
          )}
        </Alert>
      )}
    </div>
  );
}

function RunOperatorControls({
  detail,
  controls,
}: Pick<RunContentProps, "detail" | "controls">): JSX.Element {
  const { action, busy } = controls;
  const cancelable = !["PUBLISHED", "LEARNING", "FAILED", "CANCELED"].includes(detail.run.state);
  return (
    <div className="rf-actions">
      <SavedNarrationResume
        detail={detail}
        busy={busy}
        resume={() => action("resume", { reuseSavedNarration: true })}
      />
      {cancelable && (
        <Button tone="danger" disabled={busy} onClick={() => void action("cancel")}>
          Cancel run
        </Button>
      )}
      <AbandonControls detail={detail} controls={controls} />
      <RenderRecoveryAction {...controls} detail={detail} />
      {(detail.run.pauseReason === "OPERATOR_ABANDONED" ||
        detail.run.pauseReason === "EMERGENCY_STOP" ||
        recoverableAssemblyBudgetHold(detail) ||
        recoverableRenderWriterHold(detail)) && (
        <Button disabled={busy} onClick={() => void action("resume")}>
          Resume run
        </Button>
      )}
    </div>
  );
}

function AbandonControls({
  detail,
  controls: { action, busy },
}: Pick<RunContentProps, "detail" | "controls">): JSX.Element {
  const owner = useActiveWorkspace().role === "OWNER";
  const terminal = canSettleTerminalText(detail.run);
  return (
    <>
      {" "}
      {detail.steps
        .filter((step) =>
          step.confirmTerminalText
            ? owner
            : (detail.run.pauseReason?.startsWith("RECONCILE_REQUIRED") ||
                detail.run.pauseReason === "OPERATOR_ABANDONED") &&
              step.state === "RUNNING" &&
              detail.run.pauseReason.includes(step.id) &&
              !step.key.startsWith("media:text:") &&
              (step.key.startsWith("media:") || step.key.startsWith("shot-")),
        )
        .map((step) => (
          <Button
            key={step.id}
            disabled={busy}
            tone="danger"
            onClick={() => {
              const text = step.confirmTerminalText;
              const reask = text && !terminal;
              if (
                window.confirm(
                  text
                    ? terminal
                      ? `Confirm the provider call ended and settle the ${dollars(step.costMinor ?? 0)} charge?`
                      : `Request one new paid attempt? The original ${dollars(step.costMinor ?? 0)} reservation stays held. Both calls count toward the cap.`
                    : "Abandon this attempt? Only a confirmed undispatched attempt can release its reservation.",
                )
              )
                void action(
                  `steps/${step.id}/${reask ? "reask" : "abandon"}`,
                  text && !reask ? { confirmedTerminalText: true } : {},
                );
            }}
          >
            {step.confirmTerminalText
              ? terminal
                ? "Settle terminal text call"
                : "Re-ask text call"
              : `Abandon ${step.key}`}
          </Button>
        ))}
    </>
  );
}

function RunHeading({ detail, review }: { detail: TimelineDetail; review: boolean }): JSX.Element {
  const href = `/runs/${detail.run.id}`;
  const reviewHref = href + "/review";
  const title = runMetadata(detail)?.title ?? `Short ${detail.run.id.slice(0, 8)}`;
  return (
    <>
      <PageHeading
        label={review ? "02 / Review" : "01 / Production"}
        title={review ? "Review Short" : title}
        actions={
          <Badge tone="info">
            {detail.run.pauseReason?.startsWith("RECONCILE_REQUIRED")
              ? "Awaiting reconciliation"
              : runStateLabel(detail.run)}
          </Badge>
        }
      >
        {review ? title : "See how your Short is coming together."}
      </PageHeading>
      <Tabs
        label="Run views"
        items={[
          { href, label: "Live run" },
          { href: reviewHref, label: "Review" },
        ]}
        current={review ? reviewHref : href}
      />
    </>
  );
}

function LiveRun({
  detail,
  connection,
  workspaceId,
  editable,
  refresh,
}: {
  detail: TimelineDetail;
  connection: string;
  workspaceId: string;
  editable: boolean;
  refresh: () => void;
}): JSX.Element {
  return (
    <div className="rf-columns">
      <ProgressStream detail={detail} connection={connection} />
      <div className="rf-stack">
        <RunBudget detail={detail} workspaceId={workspaceId} />
        <Card>
          <h2>Critic verdict</h2>
          <CriticSummary detail={detail} />
        </Card>
        <Card>
          <AutonomyPanel
            workspaceId={workspaceId}
            run={detail.run}
            editable={editable}
            refresh={refresh}
          />
        </Card>
      </div>
    </div>
  );
}

function RunBudget({
  detail,
  workspaceId,
}: Pick<RunContentProps, "detail" | "workspaceId">): JSX.Element {
  const [showProvider, setShowProvider] = useState(false);
  return (
    <Card className="rf-stack">
      <h2>Run budget</h2>
      {detail.envelope ? (
        <Budget envelope={detail.envelope} />
      ) : (
        <p>
          ReelFurnace sets aside the budget after shot planning.
          {detail.pinnedHardCapMinor !== undefined &&
            ` The cap is ${dollars(detail.pinnedHardCapMinor)}.`}
        </p>
      )}
      {detail.remainingBudgetMinor !== undefined && (
        <p>
          <strong>{dollars(detail.remainingBudgetMinor)} remaining</strong> after any holds and
          reshoot budget.
        </p>
      )}
      <details onToggle={(event) => setShowProvider(event.currentTarget.open)}>
        <summary>Provider billing details</summary>
        {showProvider && <RunCost workspaceId={workspaceId} id={detail.run.id} revision={detail} />}
        <p>Held is money set aside for provider calls. Spent is money already recorded.</p>
        <StudioLink href="/runs/usage">Run usage</StudioLink>
      </details>
    </Card>
  );
}

function Budget({ envelope }: { envelope: NonNullable<TimelineDetail["envelope"]> }): JSX.Element {
  const { spentMinor, hardCapMinor } = envelope;
  return (
    <>
      <p>
        <strong>{dollars(spentMinor)}</strong> used of {dollars(hardCapMinor)} cap
      </p>
      {hardCapMinor > 0 && (
        <meter
          aria-label="Run budget used"
          min={0}
          max={hardCapMinor}
          value={Math.min(hardCapMinor, spentMinor)}
        />
      )}
    </>
  );
}
