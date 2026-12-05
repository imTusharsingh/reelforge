"use client";

import { useState, type JSX } from "react";
import { useNotify } from "../../components/ui/notifications";
import { Button } from "../../components/ui/primitives";
import type { TimelineDetail } from "../timeline/client";
import { automationRequest } from "./automation-api";

export function PublishingPackageRecheck({
  run,
  workspaceId,
  editable,
  refresh,
}: {
  run: TimelineDetail["run"];
  workspaceId: string;
  editable: boolean;
  refresh: () => void;
}): JSX.Element | null {
  const [busy, setBusy] = useState(false);
  const notify = useNotify();
  if (!editable || run.state !== "SCHEDULED" || run.pauseReason !== "PUBLISHING_PACKAGE_INVALID")
    return null;

  async function recheck(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      await automationRequest(workspaceId, `/${encodeURIComponent(run.id)}/retry`, true);
      notify({ tone: "success", title: "Publishing dry run completed. Nothing was uploaded." });
      refresh();
    } catch (error) {
      notify({
        tone: "danger",
        title: "Couldn’t verify the publishing package",
        detail: error instanceof Error ? error.message : "Try the check again.",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rf-actions">
      <Button tone="secondary" loading={busy} onClick={() => void recheck()}>
        Recheck publishing package
      </Button>
    </div>
  );
}
