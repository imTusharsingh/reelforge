"use client";
import { useCallback, type JSX } from "react";
import { StudioLink } from "../../components/studio-link";
import { useResource } from "../../components/ui/use-resource";
import { Alert, Button } from "../../components/ui/primitives";
import { BriefClient, type KeyStatus } from "./client";

export function useGenerationKeys(
  workspaceId: string | undefined,
  refresh = 0,
): ReturnType<typeof useResource<KeyStatus>> {
  const load = useCallback(async (): Promise<KeyStatus> => {
    if (!workspaceId) return { gemini: false, xai: false };
    return new BriefClient(workspaceId).keys();
  }, [workspaceId, refresh]);
  return useResource(load);
}

export function GenerationKeyNotice({
  keys,
  owner,
  newWorkspace = false,
}: {
  keys: ReturnType<typeof useGenerationKeys>;
  owner: boolean;
  newWorkspace?: boolean;
}): JSX.Element | null {
  if (keys.loading) return <p role="status">Checking provider keys…</p>;
  if (keys.error)
    return (
      <Alert tone="warning" title="Could not check provider keys">
        <Button tone="secondary" onClick={keys.retry}>
          Retry key check
        </Button>
      </Alert>
    );
  if (!keys.data?.gemini)
    return (
      <Alert tone="warning" title="Add a Gemini API key to generate a Short">
        {newWorkspace ? (
          "Create your channel first, then add a key in Settings → Provider keys."
        ) : owner ? (
          <StudioLink href="/settings">Open Settings → Provider keys</StudioLink>
        ) : (
          "Ask a workspace owner to add a key in Settings."
        )}
      </Alert>
    );
  return keys.data.xai ? null : (
    <p className="rf-muted">xAI video fallback is unavailable until a key is added.</p>
  );
}
