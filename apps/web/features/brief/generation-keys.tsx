"use client";
import type { JSX } from "react";
import { StudioLink } from "../../components/studio-link";
import { useGenerationKeys } from "../../components/studio-resources";
import { Alert, Button } from "../../components/ui/primitives";

export function GenerationKeyNotice({
  keys,
  owner,
  newWorkspace = false,
  discovery = false,
}: {
  keys: ReturnType<typeof useGenerationKeys>;
  owner: boolean;
  newWorkspace?: boolean;
  discovery?: boolean;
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
  if (keys.data?.unreadable?.includes("gemini"))
    return (
      <Alert tone="warning" title="The saved Gemini key can’t be read">
        {owner ? (
          <StudioLink href="/settings">Check or replace it in Settings → Provider keys</StudioLink>
        ) : (
          "Ask a workspace owner to check the saved key."
        )}
      </Alert>
    );
  if (!keys.data?.gemini)
    return (
      <Alert
        tone="warning"
        title={
          discovery
            ? "Discovery is paused until a Gemini key is added"
            : "Add a Gemini API key to generate a Short"
        }
      >
        {newWorkspace ? (
          "Create your channel first. You can add keys in the next step or later in Settings."
        ) : owner ? (
          <StudioLink href="/settings">Open Settings → Provider keys</StudioLink>
        ) : (
          "Ask a workspace owner to add a key in Settings."
        )}
      </Alert>
    );
  return discovery || keys.data.xai ? null : (
    <p className="rf-muted">
      {keys.data.unreadable?.includes("xai")
        ? "xAI video fallback is unavailable because its saved key can’t be read."
        : "xAI video fallback is unavailable until a key is added."}
    </p>
  );
}
