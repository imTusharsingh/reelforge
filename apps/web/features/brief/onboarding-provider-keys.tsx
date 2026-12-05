"use client";

import type { JSX } from "react";
import { Button, Panel } from "../../components/ui/primitives";
import { StudioLink } from "../../components/studio-link";
import type { Workspace } from "../../lib/api";
import { WorkspaceProviderKeys } from "./settings";

export function OnboardingProviderKeys({
  workspace,
  onComplete,
}: {
  workspace: Workspace;
  onComplete: ((workspace: Workspace) => void) | undefined;
}): JSX.Element {
  return (
    <Panel className="rf-wizard" aria-labelledby="onboarding-provider-title">
      <h1 id="onboarding-provider-title">Optional: Connect AI providers</h1>
      <p>Your channel and Brief are saved. No Short has been queued.</p>
      <p>Add keys now or later in Settings. Saving a key does not start generation.</p>
      <WorkspaceProviderKeys
        key={workspace.id}
        workspaceId={workspace.id}
        editable
        footer={(configured) => {
          const label = configured ? "Continue to Studio" : "Skip for now";
          return (
            <div className="rf-actions">
              {onComplete ? (
                <Button type="button" tone="secondary" onClick={() => onComplete(workspace)}>
                  {label}
                </Button>
              ) : (
                <StudioLink href="/">{label}</StudioLink>
              )}
            </div>
          );
        }}
      />
    </Panel>
  );
}
