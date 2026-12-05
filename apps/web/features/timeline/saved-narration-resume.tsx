import { useState, type JSX } from "react";
import { useActiveWorkspace } from "../../components/studio-workspace-context";
import { Alert, Button } from "../../components/ui/primitives";
import type { TimelineDetail } from "./client";
import { dollars } from "./view-model";

export function SavedNarrationResume({
  detail,
  busy,
  resume,
}: {
  detail: TimelineDetail;
  busy: boolean;
  resume: () => Promise<void>;
}): JSX.Element | null {
  const owner = useActiveWorkspace().role === "OWNER";
  const [confirmed, setConfirmed] = useState(false);
  const limit = detail.pinnedHardCapMinor;
  if (!owner || !limit || !mayReuseNarration(detail)) return null;
  return (
    <Alert tone="info" title="Try again with saved narration">
      <div className="rf-stack">
        <p>
          Recheck the saved voice and storyboard without buying them again. If they fit, the
          remaining production can spend within the original {dollars(limit)} cap, including money
          already spent.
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
            void resume();
          }}
        >
          Continue with saved narration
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
