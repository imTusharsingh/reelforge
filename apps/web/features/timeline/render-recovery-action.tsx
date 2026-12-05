import type { JSX } from "react";
import { useActiveWorkspace } from "../../components/studio-workspace-context";
import type { TimelineDetail } from "./client";
import { Button } from "../../components/ui/primitives";

function originalAttemptId(input: unknown): string | null {
  if (input == null || typeof input !== "object" || !("standaloneRender" in input)) return null;
  const claim = input.standaloneRender;
  if (claim == null || typeof claim !== "object" || !("attemptId" in claim)) return null;
  const id = claim.attemptId;
  return typeof id === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(id)
    ? id
    : null;
}

export function RenderRecoveryAction({
  detail,
  busy,
  action,
}: {
  detail: TimelineDetail;
  busy: boolean;
  action: (path: string, body?: object) => Promise<void>;
}): JSX.Element | null {
  const owner = useActiveWorkspace().role === "OWNER";
  if (!owner) return null;
  const reason = detail.run.pauseReason;
  const assembly = detail.steps.find(
    (step) => step.key === "ASSEMBLING" && step.state === "RUNNING" && step.attempt === 1,
  );
  const attemptId = originalAttemptId(assembly?.input);
  const check = (
    <Button disabled={busy} onClick={() => void action("resume", { checkOriginalRender: true })}>
      Check original render
    </Button>
  );
  if (reason === "LOCAL_RENDER_FAILED" && detail.canCheckStoppedRender) return check;
  if (reason === "RENDER_RECONCILIATION_REQUIRED")
    return (
      <>
        {check}
        <Button
          tone="secondary"
          disabled={busy || !attemptId}
          onClick={() => attemptId && void action("resume", { retireOriginalRender: attemptId })}
        >
          Retire stopped render
        </Button>
      </>
    );
  if (reason !== "RENDER_SHUTDOWN_CONFIRMED" || !attemptId) return null;
  return (
    <>
      {detail.canCheckStoppedRender && check}
      <Button
        disabled={busy}
        onClick={() => void action("resume", { replaceStoppedRender: attemptId })}
      >
        Start replacement render
      </Button>
    </>
  );
}
