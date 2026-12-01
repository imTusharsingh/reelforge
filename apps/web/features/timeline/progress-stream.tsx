import type { JSX } from "react";
import { VideoRunStateSchema } from "../../../../packages/contracts/src/foundations";
import type { RunDetailView } from "../../../../packages/contracts/src/run-experience";
import { Badge, Card } from "../../components/ui/primitives";
import { StepHistory } from "./step-history";
import { runStateLabel, stateLabel } from "./view-model";

export function ProgressStream({
  detail,
  connection,
}: {
  detail: RunDetailView;
  connection: string;
}): JSX.Element {
  const completed = completedStages(detail);
  return (
    <Card>
      <div className="rf-toolbar">
        <h2>Production progress</h2>
        <span role="status">
          <Badge tone={connection === "Live" ? "success" : "neutral"}>{connection}</Badge>
        </span>
      </div>
      <ol className="rf-timeline">
        {VideoRunStateSchema.options
          .filter(
            (state) =>
              state === detail.run.state ||
              !["FAILED", "CANCELED", "PAUSED_BUDGET", "NEEDS_HUMAN"].includes(state),
          )
          .map((state) => {
            const current = detail.run.state === state;
            const simulated =
              current && state === "PUBLISHED" && detail.run.pauseReason === "PUBLISH_DRY_RUN";
            const renderPaused =
              current && (state === "ASSEMBLING" || state === "CRITIC") && detail.run.pauseReason;
            const label = renderPaused
              ? state === "ASSEMBLING"
                ? "Assembly paused"
                : "Critic paused"
              : current
                ? runStateLabel(detail.run)
                : stateLabel(state);
            return (
              <li key={state} aria-current={current ? "step" : undefined}>
                {!current && completed.has(state) && "✓ "}
                {simulated ? "Publish simulated (dry run)" : label}
              </li>
            );
          })}
      </ol>
      <StepHistory steps={detail.steps} />
    </Card>
  );
}

function completedStages(detail: RunDetailView): ReadonlySet<string> {
  return new Set<string>(
    detail.completedStages ??
      detail.steps.filter((step) => step.state === "SUCCEEDED").map((step) => step.key),
  );
}
