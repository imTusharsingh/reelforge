import type { JSX } from "react";
import type { RunDetailView } from "../../../../packages/contracts/src/run-experience";
import { Badge } from "../../components/ui/primitives";
import { stateLabel } from "./view-model";

type Attempt = RunDetailView["steps"][number];

const namedSteps: Record<string, string> = {
  PLANNING: "Video planning",
  SCRIPTING: "Script planning",
  SHOT_PLANNING: "Storyboard planning",
  ASSEMBLING: "Video assembly",
  CRITIC: "Quality review",
  REEDIT: "Video re-edit",
  "planning:manifest:v1": "Saved production plan",
  "media:text:scriptwriter": "Write narration",
  "media:text:director": "Plan the shots",
  "media:text:art-director": "Plan the visual style",
  "media:narration": "Generate narration",
  "media:music": "Generate music",
  "local:assembly": "Render the final video",
  "quality:packaging": "Prepare title and description",
};

function stepName(key: string): string {
  if (Object.hasOwn(namedSteps, key)) return namedSteps[key]!;
  const shot = /^shot-(\d+)$/u.exec(key);
  if (shot) return `Generate shot ${Number(shot[1]) + 1}`;
  const keyframe = /^media:keyframe:(\d+):v(\d+)$/u.exec(key);
  if (keyframe) return `Shot ${Number(keyframe[1]) + 1} keyframe (v${keyframe[2]})`;
  const critic = /^media:text:critic:(\d+)$/u.exec(key);
  if (critic) return `Critic review ${critic[1]}`;
  if (key.startsWith("media:reference:")) return "Generate reference image";
  return key.includes(":") ? "Internal step" : stateLabel(key);
}

function attemptStatus(attempt: Attempt, stopped: boolean): string {
  if (attempt.awaitingReconciliation) return "Awaiting reconciliation";
  switch (attempt.state) {
    case "SUCCEEDED":
      return "Completed";
    case "WAITING_EXTERNAL":
      return "Waiting for provider";
    case "PENDING":
      return stopped ? "Not started" : "Queued";
    default:
      return stateLabel(attempt.state);
  }
}

function statusTone({ state, awaitingReconciliation }: Attempt): "success" | "warning" | "neutral" {
  if (awaitingReconciliation || state === "FAILED") return "warning";
  return state === "SUCCEEDED" ? "success" : "neutral";
}

export function StepHistory({
  steps,
  stopped,
}: {
  steps: readonly Attempt[];
  stopped: boolean;
}): JSX.Element | null {
  if (!steps.length) return null;
  const groups = new Map<string, Attempt[]>();
  for (const attempt of steps) {
    const existing = groups.get(attempt.key);
    if (existing) existing.push(attempt);
    else groups.set(attempt.key, [attempt]);
  }
  return (
    <details className="rf-step-history">
      <summary>
        Step history <span>· {groups.size} steps</span>
      </summary>
      <p>See the latest result for each step. Open a step for its attempt history.</p>
      <ul className="rf-step-history-list">
        {[...groups].map(([key, attempts]) => (
          <li key={key}>
            <StepHistoryRow stepKey={key} attempts={attempts} stopped={stopped} />
          </li>
        ))}
      </ul>
    </details>
  );
}

function StepHistoryRow({
  stepKey,
  attempts,
  stopped,
}: {
  stepKey: string;
  attempts: Attempt[];
  stopped: boolean;
}): JSX.Element {
  const ordered = attempts.toSorted((a, b) => b.attempt - a.attempt);
  const latest = ordered[0]!;
  return (
    <details className="rf-step-history-row">
      <summary>
        <span className="rf-step-history-name">{stepName(stepKey)}</span>
        <Badge tone={statusTone(latest)}>{attemptStatus(latest, stopped)}</Badge>
        <span className="rf-step-history-count">
          {attempts.length} {attempts.length === 1 ? "attempt" : "attempts"}
        </span>
      </summary>
      <div className="rf-step-history-body">
        <code>{stepKey}</code>
        <ul className="rf-step-history-attempts">
          {ordered.map((attempt) => (
            <li key={attempt.id}>
              <strong>Attempt {attempt.attempt}</strong>
              <Badge tone={statusTone(attempt)}>{attemptStatus(attempt, stopped)}</Badge>
              {attempt.providerId && <span>{attempt.providerId}</span>}
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}
