"use client";
import { useState, type JSX } from "react";
import { Button, Panel } from "./ui/primitives";
import type { Workspace } from "../lib/api";
import { offerJourney } from "../lib/studio-journey";
import { Onboarding } from "../features/brief/onboarding";
export function WorkspaceSetup({
  workspaces,
  onSelected,
  onboardingWorkspace,
}: {
  workspaces: Workspace[];
  onboardingWorkspace?: Workspace | undefined;
  onSelected: (workspace: Workspace) => void;
}): JSX.Element {
  const [creating, setCreating] = useState(false);
  if (!workspaces.length || creating || onboardingWorkspace)
    return (
      <main className="rf-onboarding">
        <Onboarding
          workspace={onboardingWorkspace}
          onComplete={(workspace) => {
            offerJourney(workspace.id);
            onSelected({ ...workspace, needsChannelSetup: false });
          }}
        />
      </main>
    );
  return (
    <main className="rf-onboarding">
      <Panel>
        <h1>Choose your workspace</h1>
        <div className="rf-actions">
          {workspaces.map((workspace) => (
            <Button key={workspace.id} onClick={() => onSelected(workspace)}>
              {workspace.name}
            </Button>
          ))}
          <Button tone="secondary" onClick={() => setCreating(true)}>
            Set up a new channel
          </Button>
        </div>
      </Panel>
    </main>
  );
}
