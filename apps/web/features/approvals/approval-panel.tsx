"use client";
import { useId, useState, type JSX } from "react";
import {
  humanGatesPass,
  type RunDetailView,
} from "../../../../packages/contracts/src/run-experience";
import { finalMedia, latestCritic, runMetadata, stateLabel } from "../timeline/view-model";
import { Badge, Button, Card, Alert } from "../../components/ui/primitives";
import { VideoPlayer } from "../../components/ui/studio";
import { useNotify } from "../../components/ui/notifications";
import { runRequest } from "../timeline/client";

export function ApprovalPanel({
  detail,
  workspaceId,
  editable,
  refresh,
}: {
  detail: RunDetailView;
  workspaceId: string;
  editable: boolean;
  refresh: () => void;
}): JSX.Element {
  const { busy, error, saved, decide } = useDecision(detail.run.id, workspaceId, refresh);
  const media = finalMedia(detail);
  return (
    <section className="rf-stack" aria-label="Review Short">
      <Card className="rf-review">
        <div className="rf-player-card">
          <VideoPlayer
            src={media.video}
            poster={media.poster}
            label={media.video ? "Final Short preview" : "Final video not available"}
          />
        </div>
        <ApprovalDecision
          detail={detail}
          editable={editable}
          busy={busy}
          saved={saved}
          decide={decide}
          error={error}
        />
      </Card>
      <ReviewMetadata detail={detail} poster={media.poster} />
      <ReviewChecks detail={detail} />
    </section>
  );
}

function ApprovalDecision({
  detail,
  editable,
  busy,
  saved,
  decide,
  error,
}: { detail: RunDetailView; editable: boolean } & ReturnType<typeof useDecision>): JSX.Element {
  const { state, pauseReason, approvedShortsAtStart } = detail.run;
  const rejected = saved === "REJECT" || pauseReason === "HUMAN_REJECTED";
  const pending = state === "AWAITING_APPROVAL" && !rejected && !saved;
  const blocked = editable
    ? approvalBlock(detail)
    : "You’re viewing this workspace in read-only mode. A workspace editor or owner must approve or reject this Short.";
  return (
    <div className="rf-stack rf-review-decision">
      <p className="rf-eyebrow">Review decision</p>
      <h2>
        {saved === "APPROVE"
          ? "Short approved"
          : rejected
            ? "Short rejected"
            : pending
              ? "Ready for your decision"
              : "Approval"}
      </h2>
      <CriticSummary detail={detail} compact />
      {pending ? (
        <DecisionActions blocked={blocked} editable={editable} busy={busy} decide={decide} />
      ) : (
        !saved &&
        !rejected && (
          <p className="rf-muted">No decision to make at this stage: {stateLabel(state)}.</p>
        )
      )}
      {state === "CRITIC" && !pauseReason && editable && <a href="#storyboard">Redo a shot</a>}
      <DecisionFeedback
        rejected={saved === "REJECT" && pauseReason !== "HUMAN_REJECTED"}
        error={error}
      />
      <ReviewHelp
        firstTen={pending && approvedShortsAtStart < 10}
        approved={approvedShortsAtStart}
      />
    </div>
  );
}

function ReviewHelp({ firstTen, approved }: { firstTen: boolean; approved: number }): JSX.Element {
  return (
    <details className="rf-review-policy">
      <summary>How reviewing works</summary>
      <p>Editors and owners can approve or reject. Viewers can watch and read the checks.</p>
      <p>
        Approval requires the policy, rights, technical, budget, and permission checks to pass. The
        Critic’s score and recommendation are advisory for human review.
      </p>
      <p>
        Approval makes the Short eligible for scheduling. It does not publish the Short immediately.
      </p>
      {firstTen && (
        <p>
          The first 10 Shorts require human approval before publishing. This channel had {approved}{" "}
          approved Shorts when the run started.
        </p>
      )}
    </details>
  );
}

function approvalBlock(detail: RunDetailView): string | null {
  if (detail.run.pauseReason !== null)
    return "Approval is blocked until the run’s pause is resolved.";
  const report = latestCritic(detail);
  if (!report) return "Approval is blocked because the required critic checks are unavailable.";
  if (humanGatesPass(report)) return null;
  const gates = (["policy", "rights", "technical", "budget", "permission"] as const).filter(
    (gate) => !report.gates[gate],
  );
  return `Approval is blocked by required checks: ${gates.join(", ")}. See Critic checks below for details.`;
}

function ReviewChecks({ detail }: { detail: RunDetailView }): JSX.Element | null {
  const report = latestCritic(detail);
  if (!report) return null;
  return (
    <Card>
      <details>
        <summary>Critic checks</summary>
        <CriticChecks report={report} />
      </details>
    </Card>
  );
}

function DecisionFeedback({
  rejected,
  error,
}: {
  rejected: boolean;
  error: string;
}): JSX.Element | null {
  if (error)
    return (
      <Alert tone="danger" title="Decision failed">
        {error}
      </Alert>
    );
  if (rejected)
    return (
      <Alert title="Rejected" tone="warning">
        Publishing is blocked for this Short.
      </Alert>
    );
  return null;
}

function DecisionActions({
  busy,
  blocked,
  editable,
  decide,
}: {
  busy: boolean;
  blocked: string | null;
  editable: boolean;
  decide: ReturnType<typeof useDecision>["decide"];
}): JSX.Element {
  const reasonId = useId();
  return (
    <div className="rf-stack">
      <div className="rf-actions">
        <Button
          disabled={busy || blocked !== null}
          aria-describedby={blocked ? reasonId : undefined}
          onClick={() => void decide("APPROVE")}
        >
          Approve Short
        </Button>
        <Button
          tone="danger"
          disabled={busy || !editable}
          aria-describedby={!editable ? reasonId : undefined}
          onClick={() => void decide("REJECT")}
        >
          Reject Short
        </Button>
      </div>
      {blocked && (
        <p id={reasonId} className="rf-muted">
          {blocked}
        </p>
      )}
    </div>
  );
}
function ReviewMetadata({
  detail,
  poster,
}: {
  detail: RunDetailView;
  poster: string | undefined;
}): JSX.Element {
  const metadata = runMetadata(detail);
  return (
    <Card>
      <h2>Publishing details</h2>
      {metadata ? (
        <dl className="rf-metadata">
          <dt>Title</dt>
          <dd>{metadata.title}</dd>
          <dt>Description</dt>
          <dd>{metadata.description || "No description"}</dd>
          <dt>Tags</dt>
          <dd className="rf-cluster">
            {metadata.tags.length
              ? metadata.tags.map((tag, index) => <Badge key={`${tag}:${index}`}>{tag}</Badge>)
              : "No tags"}
          </dd>
        </dl>
      ) : (
        <p>Publishing details are unavailable for this run.</p>
      )}
      <h3>Thumbnail</h3>
      {poster ? (
        <div className="rf-cover">
          <VideoPlayer preview poster={poster} label="Short thumbnail" />
        </div>
      ) : (
        <p>Thumbnail unavailable.</p>
      )}
    </Card>
  );
}

function useDecision(
  id: string,
  workspaceId: string,
  refresh: () => void,
): {
  busy: boolean;
  error: string;
  saved: "APPROVE" | "REJECT" | null;
  decide: (decision: "APPROVE" | "REJECT") => Promise<void>;
} {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<"APPROVE" | "REJECT" | null>(null);
  const notify = useNotify();
  const decide = async (decision: "APPROVE" | "REJECT"): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await runRequest(`run-experience/${id}/decision`, workspaceId, { decision });
      setSaved(decision);
      if (decision === "APPROVE")
        notify({ tone: "success", title: "Approved. Ready for scheduling." });
      refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, saved, decide };
}

// Already-saved reports may still contain the original, unrounded numeric summary.
function formatCriticSummary(summary: string): string {
  const scores = /^Critic score (\d+(?:\.\d+)?)\/10; novelty (\d+(?:\.\d+)?)\/10$/u.exec(summary);
  if (!scores) return summary;
  const [, score, novelty] = scores;
  return `Critic score ${Number(Number(score).toFixed(1))}/10; novelty ${Number(Number(novelty).toFixed(1))}/10`;
}

export function CriticSummary({
  detail,
  compact = false,
}: {
  detail: RunDetailView;
  compact?: boolean;
}): JSX.Element {
  const report = latestCritic(detail);
  if (
    !report &&
    ["PLANNING", "SCRIPTING", "SHOT_PLANNING", "GENERATING", "ASSEMBLING"].includes(
      detail.run.state,
    )
  )
    return <p>The critic reviews the assembled video.</p>;
  if (!report) return <p>Critic evidence is unavailable. Approval requires all hard gates.</p>;
  return (
    <div className="rf-stack">
      <Badge tone={report.recommendation === "APPROVE" ? "success" : "warning"}>
        {report.recommendation === "APPROVE" ? "Recommend approval" : "Recommend rejection"}
      </Badge>
      <p>{formatCriticSummary(report.summary)}</p>
      {!compact && <CriticChecks report={report} />}
    </div>
  );
}

function CriticChecks({
  report,
}: {
  report: NonNullable<ReturnType<typeof latestCritic>>;
}): JSX.Element {
  return (
    <ul className="rf-verdicts">
      {Object.entries(report.gates).map(([gate, pass]) => (
        <li key={gate}>
          <span>{gate}</span>
          <Badge tone={pass ? "success" : "warning"}>{pass ? "Pass" : "Needs attention"}</Badge>
        </li>
      ))}
    </ul>
  );
}
