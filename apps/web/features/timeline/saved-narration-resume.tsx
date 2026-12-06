import { useState, type JSX } from "react";
import { useActiveWorkspace } from "../../components/studio-workspace-context";
import { Alert, Button } from "../../components/ui/primitives";
import type { TimelineDetail } from "./client";
import { dollars, isMediaToolHold } from "./view-model";

type ResumePromptProps = {
  detail: TimelineDetail;
  busy: boolean;
  resume: (body: { reuseSavedNarration?: true }) => Promise<void>;
};

export function SavedNarrationResume(props: ResumePromptProps): JSX.Element {
  const { id, pauseReason } = props.detail.run;
  return <RunResumePrompt key={`${id}:${pauseReason ?? ""}`} {...props} />;
}

function RunResumePrompt({ detail, busy, resume }: ResumePromptProps): JSX.Element | null {
  const owner = useActiveWorkspace().role === "OWNER";
  const [confirmed, setConfirmed] = useState(false);
  const limit = detail.pinnedHardCapMinor;
  const mediaHold = isMediaToolHold(detail.run);
  if (!owner || !limit || (!mediaHold && !mayReuseNarration(detail))) return null;
  return (
    <Alert tone="info" title={mediaHold ? "Resume this Short" : "Try again with saved narration"}>
      <div className="rf-stack">
        <p>
          {mediaHold
            ? "Resume only after the server’s media tools are working. This keeps completed steps."
            : "Recheck the saved voice and storyboard without buying them again. If they fit, production can continue."}{" "}
          Remaining work can spend within the original {dollars(limit)} cap, including money already
          spent.
        </p>
        <label>
          <input
            type="checkbox"
            checked={confirmed}
            disabled={busy}
            onChange={(event) => setConfirmed(event.currentTarget.checked)}
          />
          Allow the remaining production within this cap
        </label>
        <Button
          disabled={!confirmed || busy}
          onClick={() => {
            setConfirmed(false);
            void resume(mediaHold ? {} : { reuseSavedNarration: true });
          }}
        >
          {mediaHold ? "Resume run" : "Continue with saved narration"}
        </Button>
      </div>
    </Alert>
  );
}

export function mayReuseNarration(detail: TimelineDetail): boolean {
  return (
    detail.run.state === "FAILED" &&
    ["NARRATION_TOO_SHORT", "NARRATION_TOO_LONG"].includes(detail.run.pauseReason ?? "") &&
    detail.steps.some((step) => step.key === "media:narration" && step.state === "SUCCEEDED") &&
    !detail.steps.some((step) => step.key.startsWith("shot-") && step.state !== "PENDING")
  );
}
