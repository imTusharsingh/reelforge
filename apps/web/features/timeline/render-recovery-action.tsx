import type { JSX } from "react";
import { useActiveWorkspace } from "../../components/studio-workspace-context";
import { Button } from "../../components/ui/primitives";

export function RenderRecoveryAction({
  reason,
  busy,
  action,
}: {
  reason: string | null;
  busy: boolean;
  action: (path: string, body?: object) => Promise<void>;
}): JSX.Element | null {
  const owner = useActiveWorkspace().role === "OWNER";
  const check = reason === "RENDER_RECONCILIATION_REQUIRED";
  if (!owner || (!check && reason !== "RENDER_SHUTDOWN_CONFIRMED")) return null;
  return (
    <Button
      disabled={busy}
      onClick={() => void action("resume", check ? { checkOriginalRender: true } : undefined)}
    >
      {check ? "Check original render" : "Resume rendering"}
    </Button>
  );
}
