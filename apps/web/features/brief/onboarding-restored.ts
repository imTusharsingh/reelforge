import { useEffect, useState, type RefObject } from "react";
import { api } from "../../lib/api";
import { submissionCheckpoint, type Progress, type SetupAction } from "./wizard-attempt";

export function useRestoredSubmission(
  progress: RefObject<Progress>,
  scope: string | undefined,
): {
  restoring: boolean;
  completed: SetupAction | undefined;
  setCompleted: (action: SetupAction | undefined) => void;
} {
  const [restoring, setRestoring] = useState(true);
  const [completed, setCompleted] = useState<SetupAction>();
  useEffect(() => {
    let active = true;
    const restored = { ...progress.current };
    void submissionCheckpoint(restored, scope)
      .then(async () => {
        if (restored.completed && restored.action === "create" && !restored.workspace) {
          const authorized = (await api.listWorkspaces().catch(() => [])).find(
            (workspace) => workspace.id === restored.workspaceId,
          );
          if (authorized) restored.workspace = authorized;
        }
        if (!active) return;
        progress.current = restored;
        if (restored.completed) setCompleted(restored.action);
      })
      .catch(() => undefined) // Confirm rechecks before sending anything and can report the error.
      .finally(() => {
        if (active) setRestoring(false);
      });
    return (): void => {
      active = false;
    };
  }, [progress, scope]);
  return { restoring, completed, setCompleted };
}
